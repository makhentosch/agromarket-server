import { Router } from 'express';
import { pool } from '../db/pool.js';
import { requireAuth, adminOnly } from '../middleware/auth.js';
import { validate, idParam } from '../middleware/validate.js';
import { orderSchema, checkoutSchema } from '../validation/schemas.js';

const router = Router();

const money = (value) => Math.round(value * 100) / 100;

// POST /api/orders с полем items - заказ из корзины (ЛР13).
// Без items запрос идёт дальше, к оптовой заявке из формы (ЛР7): старый сайт продолжает работать
const isCheckout = (req, res, next) => (Array.isArray(req.body?.items) ? next() : next('route'));

// POST /api/orders - оформить заказ (одна транзакция: всё или ничего)
router.post('/', isCheckout, requireAuth, validate(checkoutSchema), async (req, res, next) => {
  // одинаковые товары складываем: [{id 1, 2 шт}, {id 1, 3 шт}] -> {id 1: 5 шт}
  const wanted = new Map();
  for (const { productId, quantity } of req.body.items) {
    wanted.set(productId, (wanted.get(productId) || 0) + quantity);
  }
  const ids = [...wanted.keys()];

  const client = await pool.connect(); // транзакция живёт в ОДНОМ соединении
  try {
    await client.query('BEGIN');

    // FOR UPDATE блокирует строки этих товаров до COMMIT: второй заказ на тот же товар подождёт.
    // ORDER BY id - все транзакции блокируют строки в одном порядке, взаимной блокировки не будет
    const { rows: products } = await client.query(
      'SELECT id, name, price, stock FROM products WHERE id = ANY($1::int[]) ORDER BY id FOR UPDATE',
      [ids],
    );
    if (products.length !== ids.length) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Товар не найден' });
    }

    const shortage = products
      .filter((p) => p.stock < wanted.get(p.id))
      .map((p) => ({ productId: p.id, name: p.name, available: p.stock }));
    if (shortage.length > 0) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: 'Недостаточно товара', details: shortage });
    }

    // цену берём из базы, а не из запроса: клиенту верить нельзя (ЛР11)
    const total = money(products.reduce((sum, p) => sum + Number(p.price) * wanted.get(p.id), 0));
    const { rows: [order] } = await client.query(
      `INSERT INTO customer_orders (buyer_id, total, address) VALUES ($1, $2, $3)
       RETURNING id, status, total, created_at`,
      [req.user.id, total, req.body.address],
    );

    for (const p of products) {
      const quantity = wanted.get(p.id);
      await client.query(
        'INSERT INTO order_items (order_id, product_id, quantity, price) VALUES ($1, $2, $3, $4)',
        [order.id, p.id, quantity, p.price],
      );
      await client.query('UPDATE products SET stock = stock - $1 WHERE id = $2', [quantity, p.id]);
    }

    await client.query('COMMIT');
    res.status(201).json({
      ...order,
      total: Number(order.total),
      items: products.map((p) => ({
        productId: p.id, name: p.name, quantity: wanted.get(p.id), price: Number(p.price),
      })),
    });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    next(err);
  } finally {
    client.release(); // вернуть соединение в пул, иначе через несколько заказов сервер «зависнет»
  }
});

// POST /api/orders без items - оптовая заявка из формы на сайте (доступна всем)
router.post('/', validate(orderSchema), async (req, res) => {
  const { name, email, phone, volume, date, comment } = req.body;

  const { rows } = await pool.query(
    `INSERT INTO orders (name, email, phone, volume, delivery_date, comment)
     VALUES ($1, $2, $3, $4, $5, $6)
     RETURNING id, name, email, phone, volume, delivery_date, comment, status, created_at`,
    [name, email, phone || null, volume, date || null, comment || null],
  );
  res.status(201).json(rows[0]);
});

// GET /api/orders - все оптовые заявки (только admin)
router.get('/', requireAuth, adminOnly, async (req, res) => {
  const { rows } = await pool.query(
    `SELECT id, name, email, phone, volume, delivery_date, comment, status, created_at
     FROM orders ORDER BY created_at DESC`,
  );
  res.json(rows);
});

// GET /api/orders/my - заказы текущего пользователя
router.get('/my', requireAuth, async (req, res) => {
  const { rows } = await pool.query(
    `SELECT o.id, o.status, o.total::float AS total, o.address, o.created_at,
            json_agg(json_build_object('productId', i.product_id, 'name', p.name,
              'quantity', i.quantity, 'price', i.price::float) ORDER BY p.name) AS items
     FROM customer_orders o
     JOIN order_items i ON i.order_id = o.id
     JOIN products p ON p.id = i.product_id
     WHERE o.buyer_id = $1
     GROUP BY o.id
     ORDER BY o.created_at DESC, o.id DESC`,
    [req.user.id],
  );
  res.json(rows);
});

// GET /api/orders/incoming - продавец (администратор) видит позиции заказов на товары магазина.
// В методичке это фермер со своими товарами; у нас все товары продаёт администратор
router.get('/incoming', requireAuth, adminOnly, async (req, res) => {
  const { rows } = await pool.query(
    `SELECT o.id AS "orderId", o.status, o.created_at, o.address, u.name AS "buyerName",
            p.name AS product, i.quantity, i.price::float AS price
     FROM order_items i
     JOIN products p ON p.id = i.product_id
     JOIN customer_orders o ON o.id = i.order_id
     JOIN users u ON u.id = o.buyer_id
     ORDER BY o.created_at DESC, o.id DESC, p.name`,
  );
  res.json(rows);
});

// POST /api/orders/:id/cancel - покупатель отменяет свой новый заказ, остатки возвращаются
router.post('/:id/cancel', requireAuth, idParam, async (req, res, next) => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows: [order] } = await client.query(
      'SELECT id, buyer_id, status FROM customer_orders WHERE id = $1 FOR UPDATE',
      [req.params.id],
    );

    // чужой заказ - тоже 404: не говорим постороннему, что такой заказ существует (IDOR)
    if (!order || order.buyer_id !== req.user.id) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Заказ не найден' });
    }
    if (order.status !== 'new') {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: 'Заказ уже нельзя отменить' });
    }

    await client.query(
      `UPDATE products p SET stock = p.stock + i.quantity
       FROM order_items i WHERE i.order_id = $1 AND p.id = i.product_id`,
      [order.id],
    );
    await client.query("UPDATE customer_orders SET status = 'cancelled' WHERE id = $1", [order.id]);
    await client.query('COMMIT');
    res.json({ id: order.id, status: 'cancelled' });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    next(err);
  } finally {
    client.release();
  }
});

export default router;
