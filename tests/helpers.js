import request from 'supertest';
import jwt from 'jsonwebtoken';
import app from '../app.js';
import { pool } from '../db/pool.js';

// Уникальный e-mail: тесты можно запускать сколько угодно раз без 409
export function uniqueEmail(prefix = 'user') {
  return `${prefix}${Date.now()}${Math.floor(Math.random() * 1000)}@test.kz`;
}

// Регистрирует нового покупателя и возвращает его токен
export async function getUserToken() {
  const res = await request(app)
    .post('/api/auth/register')
    .send({ name: 'Тестовый покупатель', email: uniqueEmail(), password: 'qwerty123' });
  return res.body.token;
}

// Входит администратором (данные из .env.test) и возвращает токен
export async function getAdminToken() {
  const res = await request(app)
    .post('/api/auth/login')
    .send({ email: process.env.ADMIN_EMAIL, password: process.env.ADMIN_PASSWORD });
  return res.body.token;
}

// --- Заказы (ЛР13) ---

// Токен подписываем сами: пароль в тестах заказов не нужен
export const tokenFor = (user) =>
  jwt.sign({ sub: String(user.id), role: user.role }, process.env.JWT_SECRET);

// Свои покупатели и товары для каждого теста. Общие таблицы не очищаем:
// на сид из db:init (администратора, каталог) опираются остальные файлы тестов
export async function seedOrders() {
  // защита от катастрофы: тестовые данные - только в тестовой базе
  if (!process.env.DATABASE_URL.includes('test')) throw new Error('seedOrders() - только для тестовой базы');

  const insertUser = async (name) => (await pool.query(
    "INSERT INTO users (name, email, password_hash, role) VALUES ($1, $2, '-', 'user') RETURNING id, role",
    [name, uniqueEmail('buyer')],
  )).rows[0];
  const insertProduct = async (name, price, stock) => (await pool.query(
    "INSERT INTO products (name, category, price, unit, stock) VALUES ($1, 'Тест', $2, 'кг', $3) RETURNING id",
    [name, price, stock],
  )).rows[0];

  const buyer = await insertUser('Айгерим');
  const buyer2 = await insertUser('Данияр');
  const { rows: [seller] } = await pool.query(
    'SELECT id, role FROM users WHERE email = $1', [process.env.ADMIN_EMAIL.toLowerCase()],
  );
  const honey = await insertProduct('Мёд гречишный', 3500, 10);
  const potato = await insertProduct('Картофель молодой', 250, 1);
  return { buyer, buyer2, seller, honey, potato };
}

export const stockOf = async (id) =>
  (await pool.query('SELECT stock FROM products WHERE id = $1', [id])).rows[0].stock;

export const ordersCountOf = async (...users) => Number((await pool.query(
  'SELECT count(*) FROM customer_orders WHERE buyer_id = ANY($1::int[])', [users.map((u) => u.id)],
)).rows[0].count);
