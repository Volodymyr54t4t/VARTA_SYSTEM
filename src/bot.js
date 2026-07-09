// ============================================================================
//  VARTA — Telegram-бот платформи
//  Авторизація по email + пароль зі звіркою з базою даних (PostgreSQL / Neon).
//  Після успішного входу бот показує інформацію відповідно до ролі користувача.
//  Стек: Node.js + Telegraf + pg + bcryptjs
// ============================================================================

import "dotenv/config";
import { Telegraf, Markup } from "telegraf";
import bcrypt from "bcryptjs";
import pg from "pg";

const { Pool } = pg;

// ----------------------------------------------------------------------------
//  Конфігурація
// ----------------------------------------------------------------------------
const BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN;
if (!BOT_TOKEN) {
  console.error(
    "[v0] Не задано TELEGRAM_BOT_TOKEN. Додайте змінну середовища з токеном від @BotFather."
  );
  process.exit(1);
}

// Та сама база даних, що й у платформі (src/server.js)
const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: { rejectUnauthorized: false },
});

// Людські назви ролей для відображення
const ROLE_LABELS = {
  guest: "Гість",
  admin: "Адміністратор",
  methodist: "Методист",
  zavuch: "Завуч",
  teacher: "Вчитель",
  student: "Учень",
  jury: "Журі",
  system: "Система",
};

const bot = new Telegraf(BOT_TOKEN);

// ----------------------------------------------------------------------------
//  Стан діалогу (у пам'яті процесу).
//  sessions[chatId] = {
//    step: "idle" | "await_email" | "await_password" | "authorized",
//    email, user: { id, email, role, status }
//  }
// ----------------------------------------------------------------------------
const sessions = new Map();

function getSession(chatId) {
  if (!sessions.has(chatId)) sessions.set(chatId, { step: "idle" });
  return sessions.get(chatId);
}

function isValidEmail(email) {
  return typeof email === "string" && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}

// ----------------------------------------------------------------------------
//  Перевірка облікових даних у базі (та сама логіка, що й /api/login)
// ----------------------------------------------------------------------------
async function authenticate(email, password) {
  const r = await pool.query("SELECT * FROM users WHERE email = $1", [
    String(email).toLowerCase(),
  ]);
  const user = r.rows[0];
  if (!user) return { ok: false, error: "Невірний email або пароль." };

  const passwordOk = await bcrypt.compare(password, user.password);
  if (!passwordOk) return { ok: false, error: "Невірний email або пароль." };

  if (user.status !== "active") {
    return { ok: false, error: "Акаунт не активовано. Спочатку підтвердіть email на платформі." };
  }

  return {
    ok: true,
    user: { id: user.id, email: user.email, role: user.role, status: user.status },
  };
}

// ----------------------------------------------------------------------------
//  Збір інформації по користувачу залежно від ролі
// ----------------------------------------------------------------------------
async function buildProfileHeader(user) {
  const p = await pool.query(
    "SELECT full_name, phone FROM user_profiles WHERE user_id = $1 ORDER BY id LIMIT 1",
    [user.id]
  );
  const profile = p.rows[0] || {};
  const roleLabel = ROLE_LABELS[user.role] || user.role;

  return [
    "✅ *Вхід виконано*",
    "",
    `👤 *${profile.full_name || "Без імені"}*`,
    `📧 ${user.email}`,
    profile.phone ? `📞 ${profile.phone}` : null,
    `🔑 Роль: *${roleLabel}*`,
    `📌 Статус: ${user.status}`,
    `🆔 ID: ${user.id}`,
  ]
    .filter(Boolean)
    .join("\n");
}

// Кількість непрочитаних сповіщень — актуально для всіх ролей
async function unreadNotifications(userId) {
  const r = await pool.query(
    "SELECT COUNT(*)::int AS c FROM notifications WHERE user_id = $1 AND is_read = false",
    [userId]
  );
  return r.rows[0]?.c || 0;
}

async function buildRoleDetails(user) {
  const lines = [];

  switch (user.role) {
    case "admin":
    case "system": {
      const totals = await pool.query(`
        SELECT
          (SELECT COUNT(*)::int FROM users)         AS users,
          (SELECT COUNT(*)::int FROM schools)       AS schools,
          (SELECT COUNT(*)::int FROM competitions)  AS competitions,
          (SELECT COUNT(*)::int FROM user_roles_requests WHERE status = 'pending') AS pending_roles
      `);
      const t = totals.rows[0];
      const byRole = await pool.query(
        "SELECT role, COUNT(*)::int AS c FROM users GROUP BY role ORDER BY c DESC"
      );
      lines.push("*Огляд платформи*");
      lines.push(`• Користувачів: ${t.users}`);
      lines.push(`• Шкіл: ${t.schools}`);
      lines.push(`• Конкурсів: ${t.competitions}`);
      lines.push(`• Запитів на роль (очікують): ${t.pending_roles}`);
      lines.push("");
      lines.push("*Користувачі за ролями:*");
      for (const row of byRole.rows) {
        lines.push(`• ${ROLE_LABELS[row.role] || row.role}: ${row.c}`);
      }
      break;
    }

    case "methodist": {
      const stats = await methodistStats(user);
      lines.push("*Панель методиста*");
      lines.push(`• Усього конкурсів: ${stats.total}`);
      lines.push(`• Опубліковано: ${stats.published}`);
      lines.push(`• Чернеток: ${stats.drafts}`);
      lines.push(`• В архіві: ${stats.archived}`);
      lines.push(`• Заявок: ${stats.applications}`);
      lines.push(`• Призначено суддів: ${stats.judges}`);
      lines.push("");
      lines.push("Скористайтеся меню, щоб керувати конкурсами, заявками, журі та шаблонами.");
      break;
    }

    case "zavuch": {
      const schools = await pool.query(
        "SELECT id, name, address FROM schools WHERE zavuch_id = $1 ORDER BY name",
        [user.id]
      );
      lines.push(`*Ваші школи* (${schools.rowCount})`);
      for (const s of schools.rows) {
        const teachers = await pool.query(
          "SELECT COUNT(*)::int AS c FROM teachers WHERE school_id = $1",
          [s.id]
        );
        const students = await pool.query(
          "SELECT COUNT(*)::int AS c FROM students WHERE school_id = $1",
          [s.id]
        );
        lines.push(
          `• #${s.id} ${s.name} — вчителів: ${teachers.rows[0].c}, учнів: ${students.rows[0].c}`
        );
      }
      if (schools.rowCount === 0) lines.push("• За вами не закріплено жодної школи.");
      break;
    }

    case "teacher": {
      const schools = await pool.query(
        `SELECT s.name, t.confirmed
         FROM teachers t JOIN schools s ON s.id = t.school_id
         WHERE t.user_id = $1`,
        [user.id]
      );
      lines.push("*Ваші школи:*");
      for (const s of schools.rows) {
        lines.push(`• ${s.name} — ${s.confirmed ? "підтверджено" : "очікує підтвердження"}`);
      }
      if (schools.rowCount === 0) lines.push("• Ви ще не закріплені за школою.");

      const students = await pool.query(
        "SELECT COUNT(*)::int AS c FROM students WHERE teacher_id = $1",
        [user.id]
      );
      lines.push("");
      lines.push(`Ваших учнів: ${students.rows[0].c}`);
      break;
    }

    case "student": {
      const info = await pool.query(
        `SELECT s.class, sc.name AS school
         FROM students s JOIN schools sc ON sc.id = s.school_id
         WHERE s.user_id = $1 LIMIT 1`,
        [user.id]
      );
      if (info.rowCount > 0) {
        lines.push(`*Школа:* ${info.rows[0].school}`);
        lines.push(`*Клас:* ${info.rows[0].class || "—"}`);
      } else {
        lines.push("Вас ще не закріплено за школою.");
      }
      const apps = await pool.query(
        `SELECT a.id, c.title, a.status
         FROM applications a JOIN competitions c ON c.id = a.competition_id
         WHERE a.student_id = $1 ORDER BY a.created_at DESC LIMIT 10`,
        [user.id]
      );
      lines.push("");
      lines.push(`*Ваші заявки* (${apps.rowCount})`);
      for (const a of apps.rows) lines.push(`• ${a.title || "конкурс"} — _${a.status}_`);

      const diplomas = await pool.query(
        "SELECT COUNT(*)::int AS c FROM diplomas WHERE student_id = $1",
        [user.id]
      );
      lines.push("");
      lines.push(`🏅 Дипломів: ${diplomas.rows[0].c}`);
      break;
    }

    case "jury": {
      const comps = await pool.query(
        `SELECT c.id, c.title, j.role
         FROM competition_judges j JOIN competitions c ON c.id = j.competition_id
         WHERE j.user_id = $1 ORDER BY c.created_at DESC`,
        [user.id]
      );
      lines.push(`*Конкурси, де ви в журі* (${comps.rowCount})`);
      for (const c of comps.rows) lines.push(`• #${c.id} ${c.title} — ${c.role}`);

      const scored = await pool.query(
        "SELECT COUNT(*)::int AS c FROM results WHERE judge_id = $1",
        [user.id]
      );
      lines.push("");
      lines.push(`Оцінено робіт: ${scored.rows[0].c}`);
      break;
    }

    default: {
      lines.push("Ваша роль ще не має розширеного доступу. Зверніться до адміністратора.");
    }
  }

  const unread = await unreadNotifications(user.id);
  lines.push("");
  lines.push(`🔔 Непрочитаних сповіщень: ${unread}`);

  return lines.join("\n");
}

// ----------------------------------------------------------------------------
//  АДМІН-РЕЖИМ: перегляд усіх даних платформи (як в адмін-панелі)
// ----------------------------------------------------------------------------
const PAGE_SIZE = 10;

// Екранування для parse_mode: HTML
function esc(s) {
  return String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

// Адмінські розділи (перегляд усіх даних платформи) доступні лише цим ролям.
const ADMIN_ROLES = ["admin", "system"];
// Роль методиста — має власний набір функцій (як у панелі методиста на сайті).
const METHODIST_ROLES = ["methodist", "admin", "system"];

function isAdmin(session) {
  return (
    session.step === "authorized" &&
    session.user &&
    ADMIN_ROLES.includes(session.user.role)
  );
}

// Доступ до методистських функцій (методист + привілейовані admin/system).
function isMethodist(session) {
  return (
    session.step === "authorized" &&
    session.user &&
    METHODIST_ROLES.includes(session.user.role)
  );
}

// Чи потрібно обмежувати вибірку лише власними конкурсами методиста.
function methodistScope(user) {
  return user.role === "methodist";
}

// Роль завуча — керує школою (вчителі, учні, конкурси школи).
const ZAVUCH_ROLES = ["zavuch", "admin", "system"];

// Доступ до функцій завуча (завуч + привілейовані admin/system).
function isZavuch(session) {
  return (
    session.step === "authorized" &&
    session.user &&
    ZAVUCH_ROLES.includes(session.user.role)
  );
}

// Чи обмежувати вибірку лише власною школою завуча (admin/system бачать усе).
function zavuchScope(user) {
  return user.role === "zavuch";
}

// Роль вчителя — керує своїми учнями, подає заявки, дивиться результати.
const TEACHER_ROLES = ["teacher", "admin", "system"];

// Доступ до функцій вчителя (вчитель + привілейовані admin/system).
function isTeacher(session) {
  return (
    session.step === "authorized" &&
    session.user &&
    TEACHER_ROLES.includes(session.user.role)
  );
}

// Чи обмежувати вибірку лише власними учнями вчителя (admin/system бачать усе).
function teacherScope(user) {
  return user.role === "teacher";
}

// Роль учня — переглядає конкурси, подає власні заявки, дивиться результати/дипломи.
const STUDENT_ROLES = ["student", "admin", "system"];

// Доступ до функцій учня (учень + привілейовані admin/system).
function isStudent(session) {
  return (
    session.step === "authorized" &&
    session.user &&
    STUDENT_ROLES.includes(session.user.role)
  );
}

// Роль журі — оцінює заявки призначених конкурсів (0–100), лишає коментарі.
const JURY_ROLES = ["jury", "admin", "system"];

// Доступ до функцій журі (журі + привілейовані admin/system).
function isJury(session) {
  return (
    session.step === "authorized" &&
    session.user &&
    JURY_ROLES.includes(session.user.role)
  );
}

// admin/system бачать усі конкурси; звичайне журі — лише призначені.
function juryPrivileged(user) {
  return user.role === "admin" || user.role === "system";
}

// Опис кожного розділу: як отримати сторінку даних і як показати рядок.
// Запити повторюють ті самі, що й адмінські ендпоінти в src/server.js.
const ADMIN_SECTIONS = {
  users: {
    title: "👥 Користувачі",
    async page(offset) {
      const total = (await pool.query("SELECT COUNT(*)::int AS c FROM users")).rows[0].c;
      const r = await pool.query(
        `SELECT u.id, u.email, u.role, u.status, p.full_name
           FROM users u
           LEFT JOIN user_profiles p ON p.user_id = u.id
          ORDER BY u.created_at DESC
          LIMIT $1 OFFSET $2`,
        [PAGE_SIZE, offset]
      );
      return { total, rows: r.rows };
    },
    format: (u) =>
      `#${u.id} <b>${esc(u.full_name || u.email)}</b>\n` +
      `   📧 ${esc(u.email)}\n` +
      `   🔑 ${esc(ROLE_LABELS[u.role] || u.role)} · ${esc(u.status)}`,
  },

  schools: {
    title: "🏫 Школи",
    async page(offset) {
      const total = (await pool.query("SELECT COUNT(*)::int AS c FROM schools")).rows[0].c;
      const r = await pool.query(
        `SELECT s.id, s.name, s.address, c.name AS city_name, r.name AS region_name
           FROM schools s
           JOIN cities c ON c.id = s.city_id
           JOIN regions r ON r.id = c.region_id
          ORDER BY r.name, c.name, s.name
          LIMIT $1 OFFSET $2`,
        [PAGE_SIZE, offset]
      );
      return { total, rows: r.rows };
    },
    format: (s) =>
      `#${s.id} <b>${esc(s.name)}</b>\n` +
      `   📍 ${esc(s.region_name)}, ${esc(s.city_name)}` +
      (s.address ? ` · ${esc(s.address)}` : ""),
  },

  regions: {
    title: "🗺 Області",
    async page(offset) {
      const total = (await pool.query("SELECT COUNT(*)::int AS c FROM regions")).rows[0].c;
      const r = await pool.query(
        `SELECT r.id, r.name,
                (SELECT COUNT(*)::int FROM cities c WHERE c.region_id = r.id) AS cities_count
           FROM regions r
          ORDER BY r.name
          LIMIT $1 OFFSET $2`,
        [PAGE_SIZE, offset]
      );
      return { total, rows: r.rows };
    },
    format: (r) => `#${r.id} <b>${esc(r.name)}</b> — міст: ${r.cities_count}`,
  },

  cities: {
    title: "🏙 Міста",
    async page(offset) {
      const total = (await pool.query("SELECT COUNT(*)::int AS c FROM cities")).rows[0].c;
      const r = await pool.query(
        `SELECT c.id, c.name, r.name AS region_name,
                (SELECT COUNT(*)::int FROM schools s WHERE s.city_id = c.id) AS schools_count
           FROM cities c
           JOIN regions r ON r.id = c.region_id
          ORDER BY r.name, c.name
          LIMIT $1 OFFSET $2`,
        [PAGE_SIZE, offset]
      );
      return { total, rows: r.rows };
    },
    format: (c) =>
      `#${c.id} <b>${esc(c.name)}</b> (${esc(c.region_name)}) — шкіл: ${c.schools_count}`,
  },

  "role-requests": {
    title: "📋 Запити на ролі",
    async page(offset) {
      const total = (await pool.query("SELECT COUNT(*)::int AS c FROM user_roles_requests")).rows[0].c;
      const r = await pool.query(
        `SELECT rr.id, rr.role, rr.status, u.email, p.full_name
           FROM user_roles_requests rr
           JOIN users u ON u.id = rr.user_id
           LEFT JOIN user_profiles p ON p.user_id = u.id
          ORDER BY rr.created_at DESC
          LIMIT $1 OFFSET $2`,
        [PAGE_SIZE, offset]
      );
      return { total, rows: r.rows };
    },
    format: (rr) =>
      `#${rr.id} <b>${esc(rr.full_name || rr.email)}</b>\n` +
      `   → ${esc(ROLE_LABELS[rr.role] || rr.role)} · <i>${esc(rr.status)}</i>`,
  },

  competitions: {
    title: "🏆 Конкурси",
    async page(offset) {
      const total = (await pool.query("SELECT COUNT(*)::int AS c FROM competitions")).rows[0].c;
      const r = await pool.query(
        `SELECT c.id, c.title, c.status, p.full_name AS methodist
           FROM competitions c
           LEFT JOIN user_profiles p ON p.user_id = c.methodist_id
          ORDER BY c.created_at DESC
          LIMIT $1 OFFSET $2`,
        [PAGE_SIZE, offset]
      );
      return { total, rows: r.rows };
    },
    format: (c) =>
      `#${c.id} <b>${esc(c.title)}</b> · <i>${esc(c.status)}</i>` +
      (c.methodist ? `\n   👤 ${esc(c.methodist)}` : ""),
  },

  logs: {
    title: "📜 Логи системи",
    async page(offset) {
      const total = (await pool.query("SELECT COUNT(*)::int AS c FROM system_logs")).rows[0].c;
      const r = await pool.query(
        `SELECT l.id, l.action, l.details, l.created_at, u.email AS actor
           FROM system_logs l
           LEFT JOIN users u ON u.id = l.user_id
          ORDER BY l.created_at DESC
          LIMIT $1 OFFSET $2`,
        [PAGE_SIZE, offset]
      );
      return { total, rows: r.rows };
    },
    format: (l) =>
      `<b>${esc(l.action)}</b>${l.details ? ` — ${esc(l.details)}` : ""}\n` +
      `   👤 ${esc(l.actor || "система")}`,
  },
};

// Формує текст сторінки розділу + інлайн-кнопки навігації
async function renderAdminSection(key, page) {
  const section = ADMIN_SECTIONS[key];
  const offset = page * PAGE_SIZE;
  const { total, rows } = await section.page(offset);
  const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  const header =
    `<b>${esc(section.title)}</b> — всього: ${total}\n` +
    `Сторінка ${page + 1}/${pages}`;
  const body = rows.length ? rows.map(section.format).join("\n\n") : "Порожньо.";

  const nav = [];
  if (page > 0) nav.push(Markup.button.callback("⬅️ Назад", `adm:${key}:${page - 1}`));
  if (page < pages - 1) nav.push(Markup.button.callback("Далі ➡️", `adm:${key}:${page + 1}`));

  return {
    text: `${header}\n\n${body}`,
    keyboard: nav.length ? Markup.inlineKeyboard([nav]) : undefined,
  };
}

async function sendAdminSection(ctx, key) {
  const session = getSession(ctx.chat.id);
  if (!isAdmin(session)) {
    return ctx.reply("Цей розділ доступний лише адміністратору.");
  }
  const { text, keyboard } = await renderAdminSection(key, 0);
  return ctx.reply(text, { parse_mode: "HTML", ...(keyboard || {}) });
}

// Меню для звичайних ролей
const menuKeyboard = Markup.keyboard([["👤 Мій профіль", "🔔 Сповіщення"], ["🚪 Вийти"]])
  .resize();

// Розширене меню адміністратора — перегляд усіх даних платформи
const adminMenuKeyboard = Markup.keyboard([
  ["👥 Користувачі", "🏫 Школи"],
  ["🗺 Області", "🏙 Міста"],
  ["📋 Запити ролей", "🏆 Конкурси"],
  ["📜 Логи", "📊 Статистика"],
  ["🔔 Сповіщення", "👤 Мій профіль"],
  ["🚪 Вийти"],
]).resize();

// Меню методиста — повний набір функцій панелі методиста
const methodistMenuKeyboard = Markup.keyboard([
  ["🏆 Мої конкурси", "➕ Створити конкурс"],
  ["📝 Заявки", "🏅 Результати"],
  ["⚖️ Журі", "🗂 Шаблони"],
  ["📊 Статистика", "📈 Аналітика"],
  ["🔔 Сповіщення", "👤 Мій профіль"],
  ["🚪 Вийти"],
]).resize();

// Меню завуча — керування школою (вчителі, учні, конкурси школи)
const zavuchMenuKeyboard = Markup.keyboard([
  ["🏫 Моя школа", "📊 Статистика школи"],
  ["👨‍🏫 Вчителі", "🎓 Учні"],
  ["🏆 Конкурси школи", "📈 Аналітика"],
  ["🔔 Сповіщення", "👤 Мій профіль"],
  ["🚪 Вийти"],
]).resize();

// Меню вчителя — повний набір функцій панелі вчителя
// (учні, подання заявок, конкурси, результати, статистика, аналітика)
const teacherMenuKeyboard = Markup.keyboard([
  ["🎓 Мої учні", "📨 Подати учня"],
  ["🏆 Усі конкурси", "🎯 Мої конкурси"],
  ["🏅 Результати учнів", "🏫 Школа"],
  ["📊 Статистика", "📈 Аналітика"],
  ["🔔 Сповіщення", "👤 Мій профіль"],
  ["🚪 Вийти"],
]).resize();

// Меню учня — повний набір функцій панелі учня
// (конкурси, подання власної заявки, мої заявки, результати, дипломи, статистика)
const studentMenuKeyboard = Markup.keyboard([
  ["🏆 Доступні конкурси", "📝 Подати заявку"],
  ["📄 Мої заявки", "🏅 Мої результати"],
  ["🎓 Мої дипломи", "🏫 Моя школа"],
  ["📊 Статистика", "🔔 Сповіщення"],
  ["👤 Мій профіль"],
  ["🚪 Вийти"],
]).resize();

// Меню журі — повний набір функцій панелі журі
// (призначені конкурси, оцінювання заявок, статистика)
const juryMenuKeyboard = Markup.keyboard([
  ["⚖️ Мої конкурси", "⭐ Оцінювання"],
  ["📊 Статистика", "🔔 Сповіщення"],
  ["👤 Мій профіль", "🚪 Вийти"],
]).resize();

// Обирає меню відповідно до ролі користувача.
function keyboardFor(user) {
  if (ADMIN_ROLES.includes(user.role)) return adminMenuKeyboard;
  if (user.role === "methodist") return methodistMenuKeyboard;
  if (user.role === "zavuch") return zavuchMenuKeyboard;
  if (user.role === "teacher") return teacherMenuKeyboard;
  if (user.role === "student") return studentMenuKeyboard;
  if (user.role === "jury") return juryMenuKeyboard;
  return menuKeyboard;
}

// ----------------------------------------------------------------------------
//  Хендлери
// ----------------------------------------------------------------------------
bot.start(async (ctx) => {
  const session = getSession(ctx.chat.id);
  session.step = "await_email";
  session.email = null;
  session.user = null;
  await ctx.reply(
    "👋 Вітаю у боті платформи *VARTA*!\n\nДля входу введіть вашу *електр��нну пошту*:",
    { parse_mode: "Markdown" }
  );
});

bot.command("logout", async (ctx) => {
  sessions.set(ctx.chat.id, { step: "idle" });
  await ctx.reply("Ви вийшли із системи. Натисніть /start, щоб увійти знову.", Markup.removeKeyboard());
});

bot.hears("🚪 Вийти", async (ctx) => {
  sessions.set(ctx.chat.id, { step: "idle" });
  await ctx.reply("Ви вийшли із системи. Натисніть /start, щоб увійти знову.", Markup.removeKeyboard());
});

bot.hears("👤 Мій профіль", async (ctx) => {
  const session = getSession(ctx.chat.id);
  if (session.step !== "authorized" || !session.user) {
    return ctx.reply("Спершу увійдіть: /start");
  }
  const header = await buildProfileHeader(session.user);
  const details = await buildRoleDetails(session.user);
  await ctx.reply(`${header}\n\n${details}`, { parse_mode: "Markdown" });
});

bot.hears("🔔 Сповіщення", async (ctx) => {
  const session = getSession(ctx.chat.id);
  if (session.step !== "authorized" || !session.user) {
    return ctx.reply("Спершу увійдіть: /start");
  }
  const r = await pool.query(
    `SELECT message, is_read, created_at FROM notifications
     WHERE user_id = $1 ORDER BY created_at DESC LIMIT 10`,
    [session.user.id]
  );
  if (r.rowCount === 0) return ctx.reply("У вас немає сповіщень.");
  const text = r.rows
    .map((n) => `${n.is_read ? "▫️" : "🔹"} ${n.message}`)
    .join("\n\n");
  await ctx.reply(`*Останні сповіщення:*\n\n${text}`, { parse_mode: "Markdown" });
});

// --- Адмінські розділи (перегляд усіх даних платформи) ---
bot.hears("👥 Користувачі", (ctx) => sendAdminSection(ctx, "users"));
bot.hears("🏫 Школи", (ctx) => sendAdminSection(ctx, "schools"));
bot.hears("🗺 Області", (ctx) => sendAdminSection(ctx, "regions"));
bot.hears("🏙 Міста", (ctx) => sendAdminSection(ctx, "cities"));
bot.hears("📋 Запити ролей", (ctx) => sendAdminSection(ctx, "role-requests"));
bot.hears("🏆 Конкурси", (ctx) => sendAdminSection(ctx, "competitions"));
bot.hears("📜 Логи", (ctx) => sendAdminSection(ctx, "logs"));

// Пагінація адмінських списків (інлайн-кнопки ⬅️ / ➡️)
bot.action(/^adm:([a-z-]+):(\d+)$/, async (ctx) => {
  const session = getSession(ctx.chat.id);
  if (!isAdmin(session)) return ctx.answerCbQuery("Немає доступу");
  const key = ctx.match[1];
  const page = parseInt(ctx.match[2], 10);
  if (!ADMIN_SECTIONS[key]) return ctx.answerCbQuery();
  try {
    const { text, keyboard } = await renderAdminSection(key, page);
    await ctx.answerCbQuery();
    await ctx.editMessageText(text, { parse_mode: "HTML", ...(keyboard || {}) });
  } catch (err) {
    console.error("[v0] Помилка пагінації:", err.message);
    await ctx.answerCbQuery("Помилка завантаження");
  }
});

// ============================================================================
//  ПАНЕЛЬ МЕТОДИСТА В БОТІ
//  Повністю відтворює можливості веб-панелі методиста (src/server.js):
//  конкурси (створення/редагування/публікація/архів/видалення), секції,
//  журі, заявки (розгляд), результати, шаблони, статистика та аналітика.
//  Методист бачить лише свої конкурси; admin/system — усі.
// ============================================================================
const COMP_STATUS_LABELS = { draft: "чернетка", published: "опубліковано", archived: "архів" };
const APP_STATUS_LABELS = { submitted: "подано", accepted: "прийнято", rejected: "відхилено" };

// Зведена статистика (аналог GET /api/methodist/stats)
async function methodistStats(user) {
  const scoped = methodistScope(user);
  const params = scoped ? [user.id] : [];
  const base = scoped ? "WHERE methodist_id = $1" : "";
  const withStatus = (st) =>
    scoped ? `WHERE methodist_id = $1 AND status = '${st}'` : `WHERE status = '${st}'`;
  const [total, published, drafts, archived] = await Promise.all([
    pool.query(`SELECT COUNT(*)::int AS c FROM competitions ${base}`, params),
    pool.query(`SELECT COUNT(*)::int AS c FROM competitions ${withStatus("published")}`, params),
    pool.query(`SELECT COUNT(*)::int AS c FROM competitions ${withStatus("draft")}`, params),
    pool.query(`SELECT COUNT(*)::int AS c FROM competitions ${withStatus("archived")}`, params),
  ]);
  const scopeJoin = scoped ? "WHERE c.methodist_id = $1" : "";
  const apps = await pool.query(
    `SELECT COUNT(*)::int AS c FROM applications a JOIN competitions c ON c.id = a.competition_id ${scopeJoin}`,
    params
  );
  const judges = await pool.query(
    `SELECT COUNT(*)::int AS c FROM competition_judges cj JOIN competitions c ON c.id = cj.competition_id ${scopeJoin}`,
    params
  );
  return {
    total: total.rows[0].c,
    published: published.rows[0].c,
    drafts: drafts.rows[0].c,
    archived: archived.rows[0].c,
    applications: apps.rows[0].c,
    judges: judges.rows[0].c,
  };
}

// Перевіряє, що конкурс належить методисту (admin/system — без обмежень).
async function botOwnedCompetition(user, id) {
  const r = await pool.query("SELECT * FROM competitions WHERE id = $1", [id]);
  if (r.rowCount === 0) return null;
  const comp = r.rows[0];
  if (methodistScope(user) && comp.methodist_id !== user.id) return null;
  return comp;
}

// Список конкурсів методиста (активні або архів) з інлайн-кнопками
async function renderMyCompetitions(user, archived = false) {
  const scoped = methodistScope(user);
  const conds = [];
  const params = [];
  if (scoped) {
    params.push(user.id);
    conds.push(`c.methodist_id = $${params.length}`);
  }
  conds.push(archived ? "c.status = 'archived'" : "c.status <> 'archived'");
  const where = `WHERE ${conds.join(" AND ")}`;
  const r = await pool.query(
    `SELECT c.id, c.title, c.status,
            (SELECT COUNT(*)::int FROM applications a WHERE a.competition_id = c.id) AS apps
       FROM competitions c ${where}
      ORDER BY c.created_at DESC LIMIT 30`,
    params
  );
  const title = archived ? "🗄 Архів конкурсів" : "🏆 Мої конкурси";
  const header = `<b>${title}</b> — всього: ${r.rowCount}`;
  const rows = r.rows.map((c) => [
    Markup.button.callback(
      `#${c.id} ${c.title} · ${COMP_STATUS_LABELS[c.status] || c.status} · заявок ${c.apps}`.slice(0, 60),
      `m:c:${c.id}`
    ),
  ]);
  rows.push([
    Markup.button.callback(
      archived ? "⬅️ До активних" : "🗄 Показати архів",
      archived ? "m:comps:0" : "m:arch:0"
    ),
  ]);
  const body = r.rowCount ? "Оберіть конкурс, щоб керувати ним:" : "Поки що немає конкурсів.";
  return { text: `${header}\n\n${body}`, keyboard: Markup.inlineKeyboard(rows) };
}

// Детальна картка конкурсу + дії відповідно до статусу
async function renderCompetitionDetail(user, id) {
  const comp = await botOwnedCompetition(user, id);
  if (!comp) return null;
  const [sections, judges, apps] = await Promise.all([
    pool.query("SELECT id, name FROM competition_sections WHERE competition_id = $1 ORDER BY id", [id]),
    pool.query(
      `SELECT cj.id, u.email, p.full_name, cj.role
         FROM competition_judges cj
         JOIN users u ON u.id = cj.user_id
         LEFT JOIN user_profiles p ON p.user_id = u.id
        WHERE cj.competition_id = $1 ORDER BY cj.id`,
      [id]
    ),
    pool.query("SELECT COUNT(*)::int AS c FROM applications WHERE competition_id = $1", [id]),
  ]);

  const lines = [
    `<b>#${comp.id} ${esc(comp.title)}</b>`,
    `Статус: <i>${esc(COMP_STATUS_LABELS[comp.status] || comp.status)}</i>`,
  ];
  if (comp.description) lines.push(`\n${esc(comp.description)}`);
  lines.push("");
  lines.push(`📂 Секції (${sections.rowCount}): ${sections.rows.map((s) => esc(s.name)).join(", ") || "—"}`);
  lines.push(
    `⚖️ Журі (${judges.rowCount}): ${
      judges.rows.map((j) => esc(j.full_name || j.email)).join(", ") || "—"
    }`
  );
  lines.push(`📝 Заявок: ${apps.rows[0].c}`);

  const buttons = [];
  if (comp.status === "draft") buttons.push([Markup.button.callback("🚀 Опублікувати", `m:pub:${comp.id}`)]);
  if (comp.status === "published") buttons.push([Markup.button.callback("🗄 Архівувати", `m:arc:${comp.id}`)]);
  if (comp.status === "archived") buttons.push([Markup.button.callback("♻️ Відновити", `m:res:${comp.id}`)]);
  buttons.push([
    Markup.button.callback("➕ Секція", `m:sec:${comp.id}`),
    Markup.button.callback("⚖️ Додати журі", `m:judadd:${comp.id}`),
  ]);
  // Видалення секцій/журі, якщо вони є
  for (const s of sections.rows) {
    buttons.push([Markup.button.callback(`🗑 Секція: ${s.name}`.slice(0, 60), `m:secdel:${s.id}:${comp.id}`)]);
  }
  for (const j of judges.rows) {
    buttons.push([
      Markup.button.callback(`🗑 Журі: ${j.full_name || j.email}`.slice(0, 60), `m:juddel:${j.id}:${comp.id}`),
    ]);
  }
  buttons.push([Markup.button.callback("📝 Заявки конкурсу", `m:apps:${comp.id}`)]);
  buttons.push([
    Markup.button.callback("🗑 Видалити конкурс", `m:del:${comp.id}`),
    Markup.button.callback("⬅️ До списку", `m:comps:0`),
  ]);
  return { text: lines.join("\n"), keyboard: Markup.inlineKeyboard(buttons) };
}

// Список заявок (усіх власних конкурсів або конкретного конкурсу)
async function renderApplications(user, competitionId = null) {
  const scoped = methodistScope(user);
  const conds = [];
  const params = [];
  if (scoped) {
    params.push(user.id);
    conds.push(`c.methodist_id = $${params.length}`);
  }
  if (competitionId) {
    params.push(competitionId);
    conds.push(`a.competition_id = $${params.length}`);
  }
  const where = conds.length ? `WHERE ${conds.join(" AND ")}` : "";
  const r = await pool.query(
    `SELECT a.id, a.status, c.title AS competition_title,
            COALESCE(sp.full_name, su.email) AS student
       FROM applications a
       JOIN competitions c ON c.id = a.competition_id
       LEFT JOIN users su ON su.id = a.student_id
       LEFT JOIN user_profiles sp ON sp.user_id = a.student_id
       ${where}
      ORDER BY a.created_at DESC LIMIT 15`,
    params
  );
  if (r.rowCount === 0) return { text: "📝 Заявок поки немає.", keyboard: undefined };
  const buttons = [];
  const lines = ["<b>📝 Заявки</b>", ""];
  for (const a of r.rows) {
    lines.push(
      `#${a.id} <b>${esc(a.student || "Учень")}</b> — ${esc(a.competition_title)} · <i>${esc(
        APP_STATUS_LABELS[a.status] || a.status
      )}</i>`
    );
    buttons.push([
      Markup.button.callback(`✅ Прийняти #${a.id}`, `m:appacc:${a.id}`),
      Markup.button.callback(`❌ Відхилити #${a.id}`, `m:apprej:${a.id}`),
    ]);
  }
  return { text: lines.join("\n"), keyboard: Markup.inlineKeyboard(buttons) };
}

// Розгляд заявки (аналог PATCH /api/methodist/applications/:id)
async function reviewApplication(user, appId, status) {
  const a = await pool.query(
    `SELECT a.id, c.methodist_id FROM applications a
       JOIN competitions c ON c.id = a.competition_id WHERE a.id = $1`,
    [appId]
  );
  if (a.rowCount === 0) return { ok: false, error: "Заявку не знайдено" };
  if (methodistScope(user) && a.rows[0].methodist_id !== user.id) {
    return { ok: false, error: "Це не ваш конкурс" };
  }
  await pool.query("UPDATE applications SET status = $1 WHERE id = $2", [status, appId]);
  return { ok: true };
}

// Результати (аналог GET /api/methodist/results)
async function renderResults(user) {
  const scoped = methodistScope(user);
  const params = scoped ? [user.id] : [];
  const r = await pool.query(
    `SELECT res.score, res.comment,
            c.title AS competition_title,
            COALESCE(jp.full_name, ju.email) AS judge,
            sp.full_name AS student
       FROM results res
       JOIN applications a ON a.id = res.application_id
       JOIN competitions c ON c.id = a.competition_id
       LEFT JOIN users ju ON ju.id = res.judge_id
       LEFT JOIN user_profiles jp ON jp.user_id = res.judge_id
       LEFT JOIN user_profiles sp ON sp.user_id = a.student_id
      ${scoped ? "WHERE c.methodist_id = $1" : ""}
      ORDER BY res.created_at DESC LIMIT 20`,
    params
  );
  if (r.rowCount === 0) return "🏅 Результатів поки немає.";
  const lines = ["*🏅 Результати*", ""];
  for (const row of r.rows) {
    lines.push(
      `• ${row.student || "Учень"} — ${row.competition_title}: *${row.score ?? "—"}* балів` +
        (row.judge ? ` (журі: ${row.judge})` : "")
    );
  }
  return lines.join("\n");
}

// Доступні судді (роль jury) — аналог GET /api/methodist/judges
async function renderJuryList() {
  const r = await pool.query(
    `SELECT u.id, u.email, p.full_name
       FROM users u LEFT JOIN user_profiles p ON p.user_id = u.id
      WHERE u.role = 'jury' AND u.status = 'active'
      ORDER BY p.full_name NULLS LAST, u.email`
  );
  if (r.rowCount === 0) return "⚖️ Активних суддів (роль «Журі») поки немає.";
  const lines = ["*⚖️ Доступні судді*", "", "Щоб призначити суддю — відкрийте конкурс і натисніть «Додати журі».", ""];
  for (const j of r.rows) lines.push(`• ${j.full_name || j.email} (${j.email})`);
  return lines.join("\n");
}

// Вибір судді для призначення в конкретний конкурс
async function renderJudgePicker(competitionId) {
  const r = await pool.query(
    `SELECT u.id, u.email, p.full_name
       FROM users u LEFT JOIN user_profiles p ON p.user_id = u.id
      WHERE u.role = 'jury' AND u.status = 'active'
        AND u.id NOT IN (SELECT user_id FROM competition_judges WHERE competition_id = $1)
      ORDER BY p.full_name NULLS LAST, u.email LIMIT 30`,
    [competitionId]
  );
  if (r.rowCount === 0) {
    return { text: "Немає доступних суддів для призначення.", keyboard: undefined };
  }
  const buttons = r.rows.map((j) => [
    Markup.button.callback((j.full_name || j.email).slice(0, 60), `m:jud:${competitionId}:${j.id}`),
  ]);
  buttons.push([Markup.button.callback("⬅️ Назад до конкурсу", `m:c:${competitionId}`)]);
  return { text: "Оберіть суддю для призначення:", keyboard: Markup.inlineKeyboard(buttons) };
}

// Шаблони конкурсів (аналог GET /api/methodist/templates)
async function renderTemplates(user) {
  const scoped = methodistScope(user);
  const params = scoped ? [user.id] : [];
  const r = await pool.query(
    `SELECT t.id, t.name, p.full_name AS author
       FROM competition_templates t
       LEFT JOIN user_profiles p ON p.user_id = t.methodist_id
      ${scoped ? "WHERE t.methodist_id = $1" : ""}
      ORDER BY t.created_at DESC LIMIT 20`,
    params
  );
  if (r.rowCount === 0) return { text: "🗂 Шаблонів поки немає.", keyboard: undefined };
  const buttons = [];
  const lines = ["<b>🗂 Шаблони конкурсів</b>", ""];
  for (const t of r.rows) {
    lines.push(`#${t.id} <b>${esc(t.name)}</b>${t.author ? ` — ${esc(t.author)}` : ""}`);
    buttons.push([
      Markup.button.callback(`🚀 Створити з #${t.id}`, `m:tpluse:${t.id}`),
      Markup.button.callback(`🗑 #${t.id}`, `m:tpldel:${t.id}`),
    ]);
  }
  return { text: lines.join("\n"), keyboard: Markup.inlineKeyboard(buttons) };
}

// Аналітика (аналог GET /api/methodist/analytics)
async function renderAnalytics(user) {
  const scoped = methodistScope(user);
  const params = scoped ? [user.id] : [];
  const byStatus = await pool.query(
    `SELECT status, COUNT(*)::int AS c FROM competitions
      ${scoped ? "WHERE methodist_id = $1" : ""}
      GROUP BY status ORDER BY status`,
    params
  );
  const appsByComp = await pool.query(
    `SELECT c.title, COUNT(a.id)::int AS applications
       FROM competitions c
       LEFT JOIN applications a ON a.competition_id = c.id
      ${scoped ? "WHERE c.methodist_id = $1" : ""}
      GROUP BY c.id, c.title
      ORDER BY applications DESC LIMIT 10`,
    params
  );
  const lines = ["*📈 Аналітика*", "", "*Конкурси за статусом:*"];
  if (byStatus.rowCount === 0) lines.push("• немає даних");
  for (const s of byStatus.rows)
    lines.push(`• ${COMP_STATUS_LABELS[s.status] || s.status}: ${s.c}`);
  lines.push("");
  lines.push("*Заявки за конкурсами:*");
  if (appsByComp.rowCount === 0) lines.push("• немає даних");
  for (const a of appsByComp.rows) lines.push(`• ${a.title}: ${a.applications}`);
  return lines.join("\n");
}

// --- Обробники меню методиста ---
async function requireMethodist(ctx) {
  const session = getSession(ctx.chat.id);
  if (!isMethodist(session)) {
    await ctx.reply("Цей розділ доступний лише методисту.");
    return null;
  }
  return session;
}

bot.hears("🏆 Мої конкурси", async (ctx) => {
  const session = await requireMethodist(ctx);
  if (!session) return;
  const { text, keyboard } = await renderMyCompetitions(session.user, false);
  await ctx.reply(text, { parse_mode: "HTML", ...(keyboard || {}) });
});

bot.hears("➕ Створити конкурс", async (ctx) => {
  const session = await requireMethodist(ctx);
  if (!session) return;
  session.flow = { type: "new_comp", stage: "title" };
  await ctx.reply("➕ *Новий конкурс*\n\nВведіть *назву* конкурсу:", { parse_mode: "Markdown" });
});

bot.hears("📝 Заявки", async (ctx) => {
  const session = await requireMethodist(ctx);
  if (!session) return;
  const { text, keyboard } = await renderApplications(session.user);
  await ctx.reply(text, { parse_mode: "HTML", ...(keyboard || {}) });
});

bot.hears("🏅 Результати", async (ctx) => {
  const session = await requireMethodist(ctx);
  if (!session) return;
  await ctx.reply(await renderResults(session.user), { parse_mode: "Markdown" });
});

bot.hears("⚖️ Журі", async (ctx) => {
  const session = await requireMethodist(ctx);
  if (!session) return;
  await ctx.reply(await renderJuryList(), { parse_mode: "Markdown" });
});

bot.hears("🗂 Шаблони", async (ctx) => {
  const session = await requireMethodist(ctx);
  if (!session) return;
  const { text, keyboard } = await renderTemplates(session.user);
  await ctx.reply(text, { parse_mode: "HTML", ...(keyboard || {}) });
});

bot.hears("📊 Статистика", async (ctx) => {
  const session = getSession(ctx.chat.id);
  // Учню — його статистика по заявках, балах і дипломах
  if (session.step === "authorized" && session.user?.role === "student") {
    return ctx.reply(await studentStatsText(session.user), { parse_mode: "Markdown" });
  }
  // Вчителю — його статистика по учнях і заявках
  if (session.step === "authorized" && session.user?.role === "teacher") {
    return ctx.reply(await teacherStatsText(session.user), { parse_mode: "Markdown" });
  }
  // Журі — статистика оцінювання
  if (session.step === "authorized" && session.user?.role === "jury") {
    return ctx.reply(await juryStatsText(session.user), { parse_mode: "Markdown" });
  }
  // Адмінам показуємо огляд платформи, методисту — його статистику
  if (isAdmin(session)) {
    const details = await buildRoleDetails(session.user);
    return ctx.reply(details, { parse_mode: "Markdown" });
  }
  if (!isMethodist(session)) return ctx.reply("Цей розділ доступний лише методисту або адміністратору.");
  const s = await methodistStats(session.user);
  const text = [
    "*📊 Статистика методиста*",
    "",
    `• Усього конкурсів: ${s.total}`,
    `• Опубліковано: ${s.published}`,
    `• Чернеток: ${s.drafts}`,
    `• В архіві: ${s.archived}`,
    `• Заявок: ${s.applications}`,
    `• Призначено суддів: ${s.judges}`,
  ].join("\n");
  await ctx.reply(text, { parse_mode: "Markdown" });
});

// Примітка: обробник "📈 Аналітика" визначено нижче (охоплює методиста й завуча).

// --- Інлайн-дії методиста ---
bot.action(/^m:comps:(\d+)$/, async (ctx) => {
  const session = getSession(ctx.chat.id);
  if (!isMethodist(session)) return ctx.answerCbQuery("Немає доступу");
  const { text, keyboard } = await renderMyCompetitions(session.user, false);
  await ctx.answerCbQuery();
  await ctx.editMessageText(text, { parse_mode: "HTML", ...(keyboard || {}) });
});

bot.action(/^m:arch:(\d+)$/, async (ctx) => {
  const session = getSession(ctx.chat.id);
  if (!isMethodist(session)) return ctx.answerCbQuery("Немає доступу");
  const { text, keyboard } = await renderMyCompetitions(session.user, true);
  await ctx.answerCbQuery();
  await ctx.editMessageText(text, { parse_mode: "HTML", ...(keyboard || {}) });
});

bot.action(/^m:c:(\d+)$/, async (ctx) => {
  const session = getSession(ctx.chat.id);
  if (!isMethodist(session)) return ctx.answerCbQuery("Немає доступу");
  const detail = await renderCompetitionDetail(session.user, parseInt(ctx.match[1], 10));
  await ctx.answerCbQuery();
  if (!detail) return ctx.reply("Конкурс не знайдено або він не ваш.");
  await ctx.editMessageText(detail.text, { parse_mode: "HTML", ...(detail.keyboard || {}) });
});

// Публікація / архів / відновлення
async function changeCompetitionStatus(ctx, id, action) {
  const session = getSession(ctx.chat.id);
  if (!isMethodist(session)) return ctx.answerCbQuery("Немає доступу");
  const comp = await botOwnedCompetition(session.user, id);
  if (!comp) return ctx.answerCbQuery("Немає доступу");

  if (action === "pub") {
    const sec = await pool.query("SELECT COUNT(*)::int AS c FROM competition_sections WHERE competition_id=$1", [id]);
    const jud = await pool.query("SELECT COUNT(*)::int AS c FROM competition_judges WHERE competition_id=$1", [id]);
    if (sec.rows[0].c === 0) return ctx.answerCbQuery("Додайте хоча б одну секцію", { show_alert: true });
    if (jud.rows[0].c === 0) return ctx.answerCbQuery("Призначте хоча б одного суддю", { show_alert: true });
    await pool.query("UPDATE competitions SET status='published' WHERE id=$1", [id]);
  } else if (action === "arc") {
    await pool.query("UPDATE competitions SET status='archived' WHERE id=$1", [id]);
  } else if (action === "res") {
    await pool.query("UPDATE competitions SET status='draft' WHERE id=$1", [id]);
  }
  await ctx.answerCbQuery("Готово");
  const detail = await renderCompetitionDetail(session.user, id);
  if (detail) await ctx.editMessageText(detail.text, { parse_mode: "HTML", ...(detail.keyboard || {}) });
}

bot.action(/^m:pub:(\d+)$/, (ctx) => changeCompetitionStatus(ctx, parseInt(ctx.match[1], 10), "pub"));
bot.action(/^m:arc:(\d+)$/, (ctx) => changeCompetitionStatus(ctx, parseInt(ctx.match[1], 10), "arc"));
bot.action(/^m:res:(\d+)$/, (ctx) => changeCompetitionStatus(ctx, parseInt(ctx.match[1], 10), "res"));

// Видалення конкурсу з підтвердженням
bot.action(/^m:del:(\d+)$/, async (ctx) => {
  const session = getSession(ctx.chat.id);
  if (!isMethodist(session)) return ctx.answerCbQuery("Немає доступу");
  const id = parseInt(ctx.match[1], 10);
  await ctx.answerCbQuery();
  await ctx.editMessageText(
    "❗️ Видалити конкурс безповоротно?",
    Markup.inlineKeyboard([
      [Markup.button.callback("🗑 Так, видалити", `m:delok:${id}`), Markup.button.callback("Скасувати", `m:c:${id}`)],
    ])
  );
});

bot.action(/^m:delok:(\d+)$/, async (ctx) => {
  const session = getSession(ctx.chat.id);
  if (!isMethodist(session)) return ctx.answerCbQuery("Немає доступу");
  const id = parseInt(ctx.match[1], 10);
  const comp = await botOwnedCompetition(session.user, id);
  if (!comp) return ctx.answerCbQuery("Немає доступу");
  await pool.query("DELETE FROM competitions WHERE id=$1", [id]);
  await ctx.answerCbQuery("Конкурс видалено");
  const { text, keyboard } = await renderMyCompetitions(session.user, false);
  await ctx.editMessageText(text, { parse_mode: "HTML", ...(keyboard || {}) });
});

// Додавання секції — запускаємо текстовий флоу
bot.action(/^m:sec:(\d+)$/, async (ctx) => {
  const session = getSession(ctx.chat.id);
  if (!isMethodist(session)) return ctx.answerCbQuery("Немає доступу");
  const id = parseInt(ctx.match[1], 10);
  const comp = await botOwnedCompetition(session.user, id);
  if (!comp) return ctx.answerCbQuery("Немає доступу");
  session.flow = { type: "new_section", competitionId: id };
  await ctx.answerCbQuery();
  await ctx.reply(`➕ Введіть назву нової секції для конкурсу «${comp.title}»:`);
});

bot.action(/^m:secdel:(\d+):(\d+)$/, async (ctx) => {
  const session = getSession(ctx.chat.id);
  if (!isMethodist(session)) return ctx.answerCbQuery("Немає доступу");
  const sid = parseInt(ctx.match[1], 10);
  const cid = parseInt(ctx.match[2], 10);
  const comp = await botOwnedCompetition(session.user, cid);
  if (!comp) return ctx.answerCbQuery("Немає доступу");
  await pool.query("DELETE FROM competition_sections WHERE id=$1 AND competition_id=$2", [sid, cid]);
  await ctx.answerCbQuery("Секцію видалено");
  const detail = await renderCompetitionDetail(session.user, cid);
  if (detail) await ctx.editMessageText(detail.text, { parse_mode: "HTML", ...(detail.keyboard || {}) });
});

// Призначення журі
bot.action(/^m:judadd:(\d+)$/, async (ctx) => {
  const session = getSession(ctx.chat.id);
  if (!isMethodist(session)) return ctx.answerCbQuery("Немає доступу");
  const id = parseInt(ctx.match[1], 10);
  const comp = await botOwnedCompetition(session.user, id);
  if (!comp) return ctx.answerCbQuery("Немає доступу");
  const { text, keyboard } = await renderJudgePicker(id);
  await ctx.answerCbQuery();
  await ctx.editMessageText(text, keyboard || {});
});

bot.action(/^m:jud:(\d+):(\d+)$/, async (ctx) => {
  const session = getSession(ctx.chat.id);
  if (!isMethodist(session)) return ctx.answerCbQuery("Немає доступу");
  const cid = parseInt(ctx.match[1], 10);
  const uid = parseInt(ctx.match[2], 10);
  const comp = await botOwnedCompetition(session.user, cid);
  if (!comp) return ctx.answerCbQuery("Немає доступу");
  try {
    await pool.query(
      "INSERT INTO competition_judges (competition_id, user_id, role) VALUES ($1,$2,'judge')",
      [cid, uid]
    );
    await ctx.answerCbQuery("Суддю призначено");
  } catch (err) {
    if (err.code === "23505") return ctx.answerCbQuery("Уже призначено", { show_alert: true });
    return ctx.answerCbQuery("Помилка призначення", { show_alert: true });
  }
  const detail = await renderCompetitionDetail(session.user, cid);
  if (detail) await ctx.editMessageText(detail.text, { parse_mode: "HTML", ...(detail.keyboard || {}) });
});

bot.action(/^m:juddel:(\d+):(\d+)$/, async (ctx) => {
  const session = getSession(ctx.chat.id);
  if (!isMethodist(session)) return ctx.answerCbQuery("Немає доступу");
  const jid = parseInt(ctx.match[1], 10);
  const cid = parseInt(ctx.match[2], 10);
  const comp = await botOwnedCompetition(session.user, cid);
  if (!comp) return ctx.answerCbQuery("Немає доступу");
  await pool.query("DELETE FROM competition_judges WHERE id=$1 AND competition_id=$2", [jid, cid]);
  await ctx.answerCbQuery("Суддю знято");
  const detail = await renderCompetitionDetail(session.user, cid);
  if (detail) await ctx.editMessageText(detail.text, { parse_mode: "HTML", ...(detail.keyboard || {}) });
});

// Заявки конкретного конкурсу
bot.action(/^m:apps:(\d+)$/, async (ctx) => {
  const session = getSession(ctx.chat.id);
  if (!isMethodist(session)) return ctx.answerCbQuery("Немає доступу");
  const id = parseInt(ctx.match[1], 10);
  const comp = await botOwnedCompetition(session.user, id);
  if (!comp) return ctx.answerCbQuery("Немає доступу");
  const { text, keyboard } = await renderApplications(session.user, id);
  await ctx.answerCbQuery();
  await ctx.reply(text, { parse_mode: "HTML", ...(keyboard || {}) });
});

// Розгляд заявок
bot.action(/^m:appacc:(\d+)$/, async (ctx) => {
  const session = getSession(ctx.chat.id);
  if (!isMethodist(session)) return ctx.answerCbQuery("Немає доступу");
  const res = await reviewApplication(session.user, parseInt(ctx.match[1], 10), "accepted");
  await ctx.answerCbQuery(res.ok ? "Заявку прийнято" : res.error, { show_alert: !res.ok });
});

bot.action(/^m:apprej:(\d+)$/, async (ctx) => {
  const session = getSession(ctx.chat.id);
  if (!isMethodist(session)) return ctx.answerCbQuery("Немає доступу");
  const res = await reviewApplication(session.user, parseInt(ctx.match[1], 10), "rejected");
  await ctx.answerCbQuery(res.ok ? "Заявку відхилено" : res.error, { show_alert: !res.ok });
});

// Шаблони: створити конкурс із шаблону / видалити
bot.action(/^m:tpluse:(\d+)$/, async (ctx) => {
  const session = getSession(ctx.chat.id);
  if (!isMethodist(session)) return ctx.answerCbQuery("Немає доступу");
  const tid = parseInt(ctx.match[1], 10);
  const t = await pool.query("SELECT * FROM competition_templates WHERE id=$1", [tid]);
  if (t.rowCount === 0) return ctx.answerCbQuery("Шаблон не знайдено", { show_alert: true });
  const data = t.rows[0].data_json || {};
  const title = (data.title || t.rows[0].name || "Новий конкурс").trim();
  const comp = await pool.query(
    `INSERT INTO competitions (title, description, methodist_id, starts_at, ends_at)
     VALUES ($1,$2,$3,$4,$5) RETURNING *`,
    [title, data.description || null, session.user.id, data.starts_at || null, data.ends_at || null]
  );
  const competitionId = comp.rows[0].id;
  if (Array.isArray(data.sections)) {
    for (const sec of data.sections) {
      const name = typeof sec === "string" ? sec : sec?.name;
      if (name) await pool.query("INSERT INTO competition_sections (competition_id, name) VALUES ($1,$2)", [competitionId, name]);
    }
  }
  await pool.query(
    `INSERT INTO competition_forms (competition_id, fields_json) VALUES ($1,$2)
     ON CONFLICT (competition_id) DO UPDATE SET fields_json = EXCLUDED.fields_json`,
    [competitionId, JSON.stringify(Array.isArray(data.fields) ? data.fields : [])]
  );
  await ctx.answerCbQuery("Конкурс створено з шаблону");
  const detail = await renderCompetitionDetail(session.user, competitionId);
  if (detail) await ctx.reply(detail.text, { parse_mode: "HTML", ...(detail.keyboard || {}) });
});

bot.action(/^m:tpldel:(\d+)$/, async (ctx) => {
  const session = getSession(ctx.chat.id);
  if (!isMethodist(session)) return ctx.answerCbQuery("Немає доступу");
  const tid = parseInt(ctx.match[1], 10);
  const t = await pool.query("SELECT * FROM competition_templates WHERE id=$1", [tid]);
  if (t.rowCount === 0) return ctx.answerCbQuery("Шаблон не знайдено", { show_alert: true });
  if (methodistScope(session.user) && t.rows[0].methodist_id !== session.user.id) {
    return ctx.answerCbQuery("Недостатньо прав", { show_alert: true });
  }
  await pool.query("DELETE FROM competition_templates WHERE id=$1", [tid]);
  await ctx.answerCbQuery("Шаблон видалено");
  const { text, keyboard } = await renderTemplates(session.user);
  await ctx.editMessageText(text, { parse_mode: "HTML", ...(keyboard || {}) });
});

// Обробка текстових флоу методиста (створення конкурсу, секції тощо)
async function handleMethodistFlow(ctx, session, text) {
  const flow = session.flow;
  if (flow.type === "new_comp") {
    if (flow.stage === "title") {
      if (!text) return ctx.reply("Назва не може бути порожньою. Введіть назву конкурсу:");
      flow.title = text;
      flow.stage = "description";
      return ctx.reply("Введіть *опис* конкурсу (або надішліть «-», щоб пропустити):", {
        parse_mode: "Markdown",
      });
    }
    if (flow.stage === "description") {
      const description = text === "-" ? null : text;
      const r = await pool.query(
        `INSERT INTO competitions (title, description, methodist_id)
         VALUES ($1,$2,$3) RETURNING *`,
        [flow.title, description, session.user.id]
      );
      await pool.query(
        `INSERT INTO competition_forms (competition_id, fields_json) VALUES ($1,'[]')
         ON CONFLICT (competition_id) DO NOTHING`,
        [r.rows[0].id]
      );
      session.flow = null;
      const detail = await renderCompetitionDetail(session.user, r.rows[0].id);
      await ctx.reply("✅ Конкурс створено (чернетка). Додайте секції та журі, щоб опублікувати.", {
        parse_mode: "Markdown",
      });
      if (detail) await ctx.reply(detail.text, { parse_mode: "HTML", ...(detail.keyboard || {}) });
      return;
    }
  }
  if (flow.type === "new_section") {
    if (!text) return ctx.reply("Назва секції не може бути порожньою:");
    const comp = await botOwnedCompetition(session.user, flow.competitionId);
    if (!comp) {
      session.flow = null;
      return ctx.reply("Конкурс недоступний.");
    }
    await pool.query(
      "INSERT INTO competition_sections (competition_id, name) VALUES ($1,$2)",
      [flow.competitionId, text]
    );
    session.flow = null;
    const detail = await renderCompetitionDetail(session.user, flow.competitionId);
    await ctx.reply("✅ Секцію додано.");
    if (detail) await ctx.reply(detail.text, { parse_mode: "HTML", ...(detail.keyboard || {}) });
    return;
  }
  // Невідомий флоу — скидаємо
  session.flow = null;
  return ctx.reply("Скористайтеся меню нижче.", keyboardFor(session.user));
}

// ============================================================================
//  ПАНЕЛЬ ЗАВУЧА В БОТІ
//  Повністю відтворює можливості веб-панелі завуча (src/server.js):
//  вибір/закріплення школи, статистика школи, керування вчителями
//  (додавання, підтвердження, видалення) та учнями (додавання, клас,
//  видалення), перегляд конкурсів школи, аналітика.
//  Завуч працює лише зі своєю школою; admin/system — з першою наявною.
// ============================================================================

// Повертає школу, якою керує завуч (для admin/system — перша наявна).
async function getZavuchSchool(user) {
  if (zavuchScope(user)) {
    const r = await pool.query(
      "SELECT * FROM schools WHERE zavuch_id = $1 ORDER BY id LIMIT 1",
      [user.id]
    );
    return r.rows[0] || null;
  }
  const r = await pool.query("SELECT * FROM schools ORDER BY id LIMIT 1");
  return r.rows[0] || null;
}

// Пошук користувача за email (для додавання вчителя/учня)
async function findUserByEmail(email) {
  const r = await pool.query("SELECT id, email FROM users WHERE email = $1", [
    (email || "").toLowerCase(),
  ]);
  return r.rows[0] || null;
}

// Картка школи + перелік вільних шкіл (аналог GET /api/zavuch/me)
async function renderZavuchSchool(user) {
  const school = await getZavuchSchool(user);
  if (!school) {
    // Немає закріпленої школи — пропонуємо обрати вільну
    const free = await pool.query(
      `SELECT s.id, s.name, c.name AS city_name, r.name AS region_name
         FROM schools s
         JOIN cities c ON c.id = s.city_id
         JOIN regions r ON r.id = c.region_id
        WHERE s.zavuch_id IS NULL
        ORDER BY r.name, c.name, s.name LIMIT 30`
    );
    if (free.rowCount === 0) {
      return { text: "🏫 За вами не закріплено школи, і вільних шкіл наразі немає.", keyboard: undefined };
    }
    const buttons = free.rows.map((s) => [
      Markup.button.callback(`${s.name} (${s.city_name}, ${s.region_name})`.slice(0, 60), `z:pick:${s.id}`),
    ]);
    return {
      text: "🏫 <b>Оберіть школу</b>, якою ви керуватимете:",
      keyboard: Markup.inlineKeyboard(buttons),
    };
  }
  const info = await pool.query(
    `SELECT s.*, c.name AS city_name, r.name AS region_name
       FROM schools s
       JOIN cities c ON c.id = s.city_id
       JOIN regions r ON r.id = c.region_id
      WHERE s.id = $1`,
    [school.id]
  );
  const s = info.rows[0];
  const lines = [
    `🏫 <b>${esc(s.name)}</b>`,
    `📍 ${esc(s.region_name)}, ${esc(s.city_name)}`,
  ];
  if (s.address) lines.push(`🗺 ${esc(s.address)}`);
  return { text: lines.join("\n"), keyboard: undefined };
}

// Статистика школи (аналог GET /api/zavuch/stats)
async function zavuchStats(user) {
  const school = await getZavuchSchool(user);
  if (!school) return null;
  const [teachers, confirmed, pending, students, competitions, applications] = await Promise.all([
    pool.query("SELECT COUNT(*)::int AS c FROM teachers WHERE school_id = $1", [school.id]),
    pool.query("SELECT COUNT(*)::int AS c FROM teachers WHERE school_id = $1 AND confirmed = true", [school.id]),
    pool.query("SELECT COUNT(*)::int AS c FROM teachers WHERE school_id = $1 AND confirmed = false", [school.id]),
    pool.query("SELECT COUNT(*)::int AS c FROM students WHERE school_id = $1", [school.id]),
    pool.query(
      `SELECT COUNT(DISTINCT a.competition_id)::int AS c FROM applications a
        WHERE a.student_id IN (SELECT user_id FROM students WHERE school_id = $1)`,
      [school.id]
    ),
    pool.query(
      `SELECT COUNT(*)::int AS c FROM applications a
        WHERE a.student_id IN (SELECT user_id FROM students WHERE school_id = $1)`,
      [school.id]
    ),
  ]);
  return {
    school,
    teachers: teachers.rows[0].c,
    confirmedTeachers: confirmed.rows[0].c,
    pendingTeachers: pending.rows[0].c,
    students: students.rows[0].c,
    competitions: competitions.rows[0].c,
    applications: applications.rows[0].c,
  };
}

// Список вчителів школи з діями (аналог GET /api/zavuch/teachers)
async function renderZavuchTeachers(user) {
  const school = await getZavuchSchool(user);
  if (!school) return { text: "Спершу оберіть школу (розділ «🏫 Моя школа»).", keyboard: undefined };
  const r = await pool.query(
    `SELECT t.id, t.confirmed, u.email, p.full_name
       FROM teachers t
       JOIN users u ON u.id = t.user_id
       LEFT JOIN user_profiles p ON p.user_id = u.id
      WHERE t.school_id = $1
      ORDER BY t.confirmed ASC, p.full_name NULLS LAST, u.email LIMIT 40`,
    [school.id]
  );
  const lines = [`<b>👨‍🏫 Вчителі школи</b> — всього: ${r.rowCount}`, ""];
  const buttons = [];
  if (r.rowCount === 0) lines.push("Поки що немає вчителів.");
  for (const t of r.rows) {
    const name = t.full_name || t.email;
    lines.push(`${t.confirmed ? "✅" : "⏳"} <b>${esc(name)}</b> — ${esc(t.email)}`);
    buttons.push([
      Markup.button.callback(
        t.confirmed ? `🚫 Зняти #${t.id}` : `✅ Підтвердити #${t.id}`,
        `z:tconf:${t.id}:${t.confirmed ? 0 : 1}`
      ),
      Markup.button.callback(`🗑 #${t.id}`, `z:tdel:${t.id}`),
    ]);
  }
  buttons.push([Markup.button.callback("➕ Додати вчителя", "z:tadd")]);
  return { text: lines.join("\n"), keyboard: Markup.inlineKeyboard(buttons) };
}

// Список учнів школи з діями (аналог GET /api/zavuch/students)
async function renderZavuchStudents(user) {
  const school = await getZavuchSchool(user);
  if (!school) return { text: "Спершу оберіть школу (розділ «🏫 Моя школа»).", keyboard: undefined };
  const r = await pool.query(
    `SELECT st.id, st.class, u.email, p.full_name,
            (SELECT COUNT(*)::int FROM applications a WHERE a.student_id = u.id) AS applications
       FROM students st
       JOIN users u ON u.id = st.user_id
       LEFT JOIN user_profiles p ON p.user_id = u.id
      WHERE st.school_id = $1
      ORDER BY st.class NULLS LAST, p.full_name NULLS LAST, u.email LIMIT 40`,
    [school.id]
  );
  const lines = [`<b>🎓 Учні школи</b> — всього: ${r.rowCount}`, ""];
  const buttons = [];
  if (r.rowCount === 0) lines.push("Поки що немає учнів.");
  for (const st of r.rows) {
    const name = st.full_name || st.email;
    lines.push(`• <b>${esc(name)}</b> — клас ${esc(st.class || "—")} · заявок ${st.applications}`);
    buttons.push([Markup.button.callback(`🗑 Видалити #${st.id}`, `z:sdel:${st.id}`)]);
  }
  buttons.push([Markup.button.callback("➕ Додати учня", "z:sadd")]);
  return { text: lines.join("\n"), keyboard: Markup.inlineKeyboard(buttons) };
}

// Конкурси, в яких беруть участь учні школи (аналог GET /api/zavuch/competitions)
async function renderZavuchCompetitions(user) {
  const school = await getZavuchSchool(user);
  if (!school) return "Спершу оберіть школу (розділ «🏫 Моя школа»).";
  const r = await pool.query(
    `SELECT c.id, c.title, c.status,
            COUNT(a.id)::int AS applications,
            COUNT(*) FILTER (WHERE a.status = 'accepted')::int AS accepted,
            COUNT(*) FILTER (WHERE a.status = 'rejected')::int AS rejected
       FROM competitions c
       JOIN applications a ON a.competition_id = c.id
      WHERE a.student_id IN (SELECT user_id FROM students WHERE school_id = $1)
      GROUP BY c.id
      ORDER BY c.created_at DESC LIMIT 30`,
    [school.id]
  );
  if (r.rowCount === 0) return "🏆 Учні школи ще не беруть участі в конкурсах.";
  const lines = ["*🏆 Конкурси школи*", ""];
  for (const c of r.rows) {
    lines.push(
      `• #${c.id} ${c.title} — _${COMP_STATUS_LABELS[c.status] || c.status}_\n` +
        `  заявок: ${c.applications} · прийнято: ${c.accepted} · відхилено: ${c.rejected}`
    );
  }
  return lines.join("\n");
}

// Аналітика школи
async function renderZavuchAnalytics(user) {
  const s = await zavuchStats(user);
  if (!s) return "Спершу оберіть школу (розділ «🏫 Моя школа»).";
  const byClass = await pool.query(
    `SELECT COALESCE(class, '—') AS class, COUNT(*)::int AS c
       FROM students WHERE school_id = $1
      GROUP BY class ORDER BY class`,
    [s.school.id]
  );
  const lines = [
    "*📈 Аналітика школи*",
    "",
    `👨‍🏫 Вчителів: ${s.teachers} (підтверджено ${s.confirmedTeachers}, очікує ${s.pendingTeachers})`,
    `🎓 Учнів: ${s.students}`,
    `🏆 Конкурсів: ${s.competitions}`,
    `📝 Заявок: ${s.applications}`,
    "",
    "*Учні за класами:*",
  ];
  if (byClass.rowCount === 0) lines.push("• немає даних");
  for (const row of byClass.rows) lines.push(`• ${row.class}: ${row.c}`);
  return lines.join("\n");
}

// --- Обробники меню завуча ---
async function requireZavuch(ctx) {
  const session = getSession(ctx.chat.id);
  if (!isZavuch(session)) {
    await ctx.reply("Цей розділ доступний лише завучу.");
    return null;
  }
  return session;
}

bot.hears("🏫 Моя школа", async (ctx) => {
  const session = await requireZavuch(ctx);
  if (!session) return;
  const { text, keyboard } = await renderZavuchSchool(session.user);
  await ctx.reply(text, { parse_mode: "HTML", ...(keyboard || {}) });
});

bot.hears("📊 Статистика школи", async (ctx) => {
  const session = await requireZavuch(ctx);
  if (!session) return;
  const s = await zavuchStats(session.user);
  if (!s) return ctx.reply("Спершу оберіть школу (розділ «🏫 Моя школа»).");
  const text = [
    `*📊 Статистика — ${s.school.name}*`,
    "",
    `👨‍🏫 Вчителів: ${s.teachers}`,
    `  ✅ підтверджено: ${s.confirmedTeachers}`,
    `  ⏳ очікує: ${s.pendingTeachers}`,
    `🎓 Учнів: ${s.students}`,
    `🏆 Конкурсів: ${s.competitions}`,
    `📝 Заявок: ${s.applications}`,
  ].join("\n");
  await ctx.reply(text, { parse_mode: "Markdown" });
});

bot.hears("👨‍🏫 Вчителі", async (ctx) => {
  const session = await requireZavuch(ctx);
  if (!session) return;
  const { text, keyboard } = await renderZavuchTeachers(session.user);
  await ctx.reply(text, { parse_mode: "HTML", ...(keyboard || {}) });
});

bot.hears("🎓 Учні", async (ctx) => {
  const session = await requireZavuch(ctx);
  if (!session) return;
  const { text, keyboard } = await renderZavuchStudents(session.user);
  await ctx.reply(text, { parse_mode: "HTML", ...(keyboard || {}) });
});

bot.hears("🏆 Конкурси школи", async (ctx) => {
  const session = await requireZavuch(ctx);
  if (!session) return;
  await ctx.reply(await renderZavuchCompetitions(session.user), { parse_mode: "Markdown" });
});

bot.hears("📈 Аналітика", async (ctx) => {
  const session = getSession(ctx.chat.id);
  // Методисту — аналітика конкурсів, завучу — аналітика школи, вчителю — аналітика учнів
  if (session.step === "authorized" && session.user?.role === "teacher") {
    return ctx.reply(await renderTeacherAnalytics(session.user), { parse_mode: "Markdown" });
  }
  if (session.step === "authorized" && session.user?.role === "zavuch") {
    return ctx.reply(await renderZavuchAnalytics(session.user), { parse_mode: "Markdown" });
  }
  if (!isMethodist(session)) return ctx.reply("Цей розділ доступний лише методисту або завучу.");
  await ctx.reply(await renderAnalytics(session.user), { parse_mode: "Markdown" });
});

// --- Інлайн-дії завуча ---
// Закріпити школу за завучем
bot.action(/^z:pick:(\d+)$/, async (ctx) => {
  const session = getSession(ctx.chat.id);
  if (!isZavuch(session)) return ctx.answerCbQuery("Немає доступу");
  const id = parseInt(ctx.match[1], 10);
  const s = await pool.query("SELECT * FROM schools WHERE id = $1", [id]);
  if (s.rowCount === 0) return ctx.answerCbQuery("Школу не знайдено", { show_alert: true });
  if (zavuchScope(session.user) && s.rows[0].zavuch_id && s.rows[0].zavuch_id !== session.user.id) {
    return ctx.answerCbQuery("Школа вже має завуча", { show_alert: true });
  }
  await pool.query("UPDATE schools SET zavuch_id = $1 WHERE id = $2", [session.user.id, id]);
  await ctx.answerCbQuery("Школу закріплено");
  const { text, keyboard } = await renderZavuchSchool(session.user);
  await ctx.editMessageText(text, { parse_mode: "HTML", ...(keyboard || {}) });
});

// Підтвердити / зняти підтвердження вчителя
bot.action(/^z:tconf:(\d+):(0|1)$/, async (ctx) => {
  const session = getSession(ctx.chat.id);
  if (!isZavuch(session)) return ctx.answerCbQuery("Немає доступу");
  const school = await getZavuchSchool(session.user);
  if (!school) return ctx.answerCbQuery("Школу не визначено", { show_alert: true });
  const id = parseInt(ctx.match[1], 10);
  const confirmed = ctx.match[2] === "1";
  const t = await pool.query("SELECT * FROM teachers WHERE id = $1 AND school_id = $2", [id, school.id]);
  if (t.rowCount === 0) return ctx.answerCbQuery("Вчителя не знайдено", { show_alert: true });
  await pool.query("UPDATE teachers SET confirmed = $1 WHERE id = $2", [confirmed, id]);
  if (confirmed) {
    await pool.query(
      "UPDATE users SET role = 'teacher' WHERE id = $1 AND role IN ('guest','teacher')",
      [t.rows[0].user_id]
    );
  }
  await ctx.answerCbQuery(confirmed ? "Вчителя підтверджено" : "Підтвердження знято");
  const { text, keyboard } = await renderZavuchTeachers(session.user);
  await ctx.editMessageText(text, { parse_mode: "HTML", ...(keyboard || {}) });
});

// Видалити вчителя зі школи
bot.action(/^z:tdel:(\d+)$/, async (ctx) => {
  const session = getSession(ctx.chat.id);
  if (!isZavuch(session)) return ctx.answerCbQuery("Немає доступу");
  const school = await getZavuchSchool(session.user);
  if (!school) return ctx.answerCbQuery("Школу не визначено", { show_alert: true });
  const id = parseInt(ctx.match[1], 10);
  await pool.query("DELETE FROM teachers WHERE id = $1 AND school_id = $2", [id, school.id]);
  await ctx.answerCbQuery("Вчителя видалено");
  const { text, keyboard } = await renderZavuchTeachers(session.user);
  await ctx.editMessageText(text, { parse_mode: "HTML", ...(keyboard || {}) });
});

// Видалити учня зі школи
bot.action(/^z:sdel:(\d+)$/, async (ctx) => {
  const session = getSession(ctx.chat.id);
  if (!isZavuch(session)) return ctx.answerCbQuery("Нема�� доступу");
  const school = await getZavuchSchool(session.user);
  if (!school) return ctx.answerCbQuery("Школу не визначено", { show_alert: true });
  const id = parseInt(ctx.match[1], 10);
  await pool.query("DELETE FROM students WHERE id = $1 AND school_id = $2", [id, school.id]);
  await ctx.answerCbQuery("Учня видалено");
  const { text, keyboard } = await renderZavuchStudents(session.user);
  await ctx.editMessageText(text, { parse_mode: "HTML", ...(keyboard || {}) });
});

// Запуск текстових флоу додавання вчителя / учня
bot.action("z:tadd", async (ctx) => {
  const session = getSession(ctx.chat.id);
  if (!isZavuch(session)) return ctx.answerCbQuery("Немає доступу");
  const school = await getZavuchSchool(session.user);
  if (!school) return ctx.answerCbQuery("Спершу оберіть школу", { show_alert: true });
  session.flow = { type: "add_teacher" };
  await ctx.answerCbQuery();
  await ctx.reply("➕ Введіть *email* вчителя (користувач має бути зареєстрований):", {
    parse_mode: "Markdown",
  });
});

bot.action("z:sadd", async (ctx) => {
  const session = getSession(ctx.chat.id);
  if (!isZavuch(session)) return ctx.answerCbQuery("Немає доступу");
  const school = await getZavuchSchool(session.user);
  if (!school) return ctx.answerCbQuery("Спершу оберіть школу", { show_alert: true });
  session.flow = { type: "add_student", stage: "email" };
  await ctx.answerCbQuery();
  await ctx.reply("➕ Введіть *email* учня (користувач має бути зареєстрований):", {
    parse_mode: "Markdown",
  });
});

// Обробка текстових флоу ��авуча (додавання вчителя/учня)
async function handleZavuchFlow(ctx, session, text) {
  const flow = session.flow;
  const school = await getZavuchSchool(session.user);
  if (!school) {
    session.flow = null;
    return ctx.reply("Школу не визначено. Оберіть її в розділі «🏫 Моя школа».");
  }

  if (flow.type === "add_teacher") {
    const user = await findUserByEmail(text);
    if (!user) return ctx.reply("❌ Користувача з таким email не знайдено. Введіть email ще раз:");
    const exists = await pool.query(
      "SELECT id FROM teachers WHERE user_id = $1 AND school_id = $2",
      [user.id, school.id]
    );
    if (exists.rowCount > 0) {
      session.flow = null;
      return ctx.reply("Вчитель уже у списку школи.");
    }
    await pool.query(
      "INSERT INTO teachers (user_id, school_id, confirmed) VALUES ($1, $2, false)",
      [user.id, school.id]
    );
    session.flow = null;
    await ctx.reply("✅ Вчителя додано (очікує підтвердження).");
    const { text: t, keyboard } = await renderZavuchTeachers(session.user);
    return ctx.reply(t, { parse_mode: "HTML", ...(keyboard || {}) });
  }

  if (flow.type === "add_student") {
    if (flow.stage === "email") {
      const user = await findUserByEmail(text);
      if (!user) return ctx.reply("❌ Користувача з таким email не знайдено. Введіть email ще раз:");
      const exists = await pool.query(
        "SELECT id FROM students WHERE user_id = $1 AND school_id = $2",
        [user.id, school.id]
      );
      if (exists.rowCount > 0) {
        session.flow = null;
        return ctx.reply("Учень уже у списку школи.");
      }
      flow.userId = user.id;
      flow.stage = "class";
      return ctx.reply("Введіть *клас* учня (або надішліть «-», щоб пропустити):", {
        parse_mode: "Markdown",
      });
    }
    if (flow.stage === "class") {
      const klass = text === "-" ? null : text;
      await pool.query(
        "INSERT INTO students (user_id, school_id, class) VALUES ($1, $2, $3)",
        [flow.userId, school.id, klass]
      );
      await pool.query("UPDATE users SET role = 'student' WHERE id = $1 AND role = 'guest'", [flow.userId]);
      session.flow = null;
      await ctx.reply("✅ Учня додано до школи.");
      const { text: t, keyboard } = await renderZavuchStudents(session.user);
      return ctx.reply(t, { parse_mode: "HTML", ...(keyboard || {}) });
    }
  }

  // Невідомий флоу — скидаємо
  session.flow = null;
  return ctx.reply("Скористайтеся меню нижче.", keyboardFor(session.user));
}

// ============================================================================
//  ПАНЕЛЬ ВЧИТЕЛЯ В БОТІ
//  Повністю відтворює можливості веб-панелі вчителя (src/server.js):
//  мої учні (закріплення за email + клас, відкріплення), усі конкурси,
//  подання заявки від імені учня (конкурс → учень → секція → назва),
//  мої конкурси, результати, статистика та аналітика.
//  Вчитель працює лише зі своїми учнями; admin/system — зі школою.
// ============================================================================

// Школа, до якої прикріплено вчителя (confirmed = true). Для admin/system — пер��а.
async function getTeacherSchool(user) {
  if (!teacherScope(user)) {
    const r = await pool.query("SELECT * FROM schools ORDER BY id LIMIT 1");
    return r.rows[0] || null;
  }
  const r = await pool.query(
    `SELECT s.* FROM schools s
       JOIN teachers t ON t.school_id = s.id
      WHERE t.user_id = $1 AND t.confirmed = true
      ORDER BY s.id LIMIT 1`,
    [user.id]
  );
  return r.rows[0] || null;
}

// Фільтр вибірки учнів: вчитель — свої учні, admin/system — учні школи.
function teacherStudentFilter(user, school) {
  if (!teacherScope(user) && school) return { sql: "school_id = $1", val: [school.id] };
  return { sql: "teacher_id = $1", val: [user.id] };
}

// Зведена статистика вчителя (аналог GET /api/teacher/stats)
async function teacherStats(user) {
  const school = await getTeacherSchool(user);
  const f = teacherStudentFilter(user, school);
  const inStudents = `student_id IN (SELECT user_id FROM students WHERE ${f.sql})`;
  const [students, apps, accepted, rejected, pending, scored, avg] = await Promise.all([
    pool.query(`SELECT COUNT(*)::int AS c FROM students WHERE ${f.sql}`, f.val),
    pool.query(`SELECT COUNT(*)::int AS c FROM applications WHERE ${inStudents}`, f.val),
    pool.query(`SELECT COUNT(*)::int AS c FROM applications WHERE status = 'accepted' AND ${inStudents}`, f.val),
    pool.query(`SELECT COUNT(*)::int AS c FROM applications WHERE status = 'rejected' AND ${inStudents}`, f.val),
    pool.query(`SELECT COUNT(*)::int AS c FROM applications WHERE status = 'submitted' AND ${inStudents}`, f.val),
    pool.query(
      `SELECT COUNT(DISTINCT r.application_id)::int AS c FROM results r
        WHERE r.application_id IN (SELECT id FROM applications WHERE ${inStudents})`,
      f.val
    ),
    pool.query(
      `SELECT COALESCE(ROUND(AVG(r.score), 2), 0) AS avg FROM results r
        WHERE r.application_id IN (SELECT id FROM applications WHERE ${inStudents})`,
      f.val
    ),
  ]);
  return {
    students: students.rows[0].c,
    applications: apps.rows[0].c,
    accepted: accepted.rows[0].c,
    rejected: rejected.rows[0].c,
    pending: pending.rows[0].c,
    scored: scored.rows[0].c,
    avgScore: Number(avg.rows[0].avg),
  };
}

async function teacherStatsText(user) {
  const s = await teacherStats(user);
  return [
    "*📊 Статистика вчителя*",
    "",
    `🎓 Моїх учнів: ${s.students}`,
    `📝 Подано заявок: ${s.applications}`,
    `✅ Прийнято: ${s.accepted}`,
    `❌ Відхилено: ${s.rejected}`,
    `⏳ Очікують: ${s.pending}`,
    `🏅 Оцінено: ${s.scored}`,
    `📈 Середній бал: ${s.avgScore}`,
  ].join("\n");
}

// Список учнів вчителя з діями (аналог GET /api/teacher/students)
async function renderTeacherStudents(user) {
  const school = await getTeacherSchool(user);
  const f = teacherStudentFilter(user, school);
  const r = await pool.query(
    `SELECT st.id, st.class, u.id AS user_id, u.email, p.full_name,
            (SELECT COUNT(*)::int FROM applications a WHERE a.student_id = u.id) AS applications
       FROM students st
       JOIN users u ON u.id = st.user_id
       LEFT JOIN user_profiles p ON p.user_id = u.id
      WHERE ${f.sql}
      ORDER BY st.class NULLS LAST, p.full_name NULLS LAST, u.email LIMIT 40`,
    f.val
  );
  const lines = [`<b>🎓 Мої учні</b> — всього: ${r.rowCount}`, ""];
  const buttons = [];
  if (r.rowCount === 0) lines.push("У вас ще немає закріплених учнів.");
  for (const st of r.rows) {
    const name = st.full_name || st.email;
    lines.push(`• <b>${esc(name)}</b> — клас ${esc(st.class || "—")} · заявок ${st.applications}`);
    buttons.push([Markup.button.callback(`🔓 Відкріпити #${st.id}`.slice(0, 60), `t:sdel:${st.id}`)]);
  }
  buttons.push([Markup.button.callback("➕ Закріпити учня", "t:sadd")]);
  return { text: lines.join("\n"), keyboard: Markup.inlineKeyboard(buttons) };
}

// Опубліковані конкурси, доступні для подання (аналог GET /api/teacher/competitions)
async function renderTeacherCompetitions(user) {
  const r = await pool.query(
    `SELECT c.id, c.title, c.starts_at, c.ends_at,
            (SELECT COUNT(*)::int FROM competition_sections s WHERE s.competition_id = c.id) AS sections
       FROM competitions c
      WHERE c.status = 'published'
      ORDER BY c.starts_at NULLS LAST, c.created_at DESC LIMIT 30`
  );
  const lines = [`<b>🏆 Усі конкурси</b> — опубліковано: ${r.rowCount}`, ""];
  const buttons = [];
  if (r.rowCount === 0) lines.push("Наразі немає опублікованих конкурсів.");
  for (const c of r.rows) {
    lines.push(`• #${c.id} <b>${esc(c.title)}</b> — секцій: ${c.sections}`);
    buttons.push([Markup.button.callback(`📨 Подати учня — ${c.title}`.slice(0, 60), `t:sub:c:${c.id}`)]);
  }
  return { text: lines.join("\n"), keyboard: Markup.inlineKeyboard(buttons) };
}

// Конкурси, у яких беруть участь учні вчителя (аналог GET /api/teacher/my-competitions)
async function renderTeacherMyCompetitions(user) {
  // admin/system бачать усі конкурси школи, вчитель — де є його учні
  const scoped = teacherScope(user);
  let r;
  if (scoped) {
    r = await pool.query(
      `SELECT c.id, c.title, c.status,
              COUNT(a.id)::int AS applications,
              COUNT(*) FILTER (WHERE a.status = 'accepted')::int AS accepted,
              COUNT(*) FILTER (WHERE a.status = 'rejected')::int AS rejected,
              COUNT(*) FILTER (WHERE a.status = 'submitted')::int AS pending
         FROM competitions c
         JOIN applications a ON a.competition_id = c.id
        WHERE a.student_id IN (SELECT user_id FROM students WHERE teacher_id = $1)
        GROUP BY c.id
        ORDER BY c.created_at DESC LIMIT 30`,
      [user.id]
    );
  } else {
    const school = await getTeacherSchool(user);
    if (!school) return "🏫 Школу не визначено.";
    r = await pool.query(
      `SELECT c.id, c.title, c.status,
              COUNT(a.id)::int AS applications,
              COUNT(*) FILTER (WHERE a.status = 'accepted')::int AS accepted,
              COUNT(*) FILTER (WHERE a.status = 'rejected')::int AS rejected,
              COUNT(*) FILTER (WHERE a.status = 'submitted')::int AS pending
         FROM competitions c
         JOIN applications a ON a.competition_id = c.id
        WHERE a.student_id IN (SELECT user_id FROM students WHERE school_id = $1)
        GROUP BY c.id
        ORDER BY c.created_at DESC LIMIT 30`,
      [school.id]
    );
  }
  if (r.rowCount === 0) return "🎯 Ваші учні ще не подавали заявок.";
  const lines = ["*🎯 Мої конкурси*", ""];
  for (const c of r.rows) {
    lines.push(
      `• #${c.id} ${c.title} — _${COMP_STATUS_LABELS[c.status] || c.status}_\n` +
        `  заявок: ${c.applications} · ✅ ${c.accepted} · ❌ ${c.rejected} · ⏳ ${c.pending}`
    );
  }
  return lines.join("\n");
}

// Результати заявок учнів вчителя (аналог GET /api/teacher/results)
async function renderTeacherResults(user) {
  const scoped = teacherScope(user);
  const where = scoped ? "st.teacher_id = $1" : "1=1";
  const val = scoped ? [user.id] : [];
  const r = await pool.query(
    `SELECT a.status,
            c.title AS competition_title,
            sec.name AS section_name,
            p.full_name AS student_name, u.email AS student_email,
            res.score, res.comment,
            jp.full_name AS judge_name
       FROM applications a
       JOIN students st ON st.user_id = a.student_id
       JOIN users u ON u.id = a.student_id
       LEFT JOIN user_profiles p ON p.user_id = u.id
       JOIN competitions c ON c.id = a.competition_id
       LEFT JOIN competition_sections sec ON sec.id = a.section_id
       LEFT JOIN results res ON res.application_id = a.id
       LEFT JOIN user_profiles jp ON jp.user_id = res.judge_id
      WHERE ${where}
      ORDER BY a.created_at DESC LIMIT 20`,
    val
  );
  if (r.rowCount === 0) return "🏅 Поки що немає результатів.";
  const lines = ["*🏅 Результати учнів*", ""];
  for (const row of r.rows) {
    const student = row.student_name || row.student_email;
    const status = APP_STATUS_LABELS[row.status] || row.status;
    lines.push(
      `• ${student} — ${row.competition_title}` +
        (row.section_name ? ` (${row.section_name})` : "") +
        `\n  статус: _${status}_ · бал: *${row.score ?? "—"}*` +
        (row.judge_name ? ` · журі: ${row.judge_name}` : "")
    );
  }
  return lines.join("\n");
}

// Картка школи вчителя + статус підтвердження (аналог GET /api/teacher/me)
async function renderTeacherSchool(user) {
  const school = await getTeacherSchool(user);
  if (!school) {
    return "🏫 Вас ще не закріплено за школою. Зверніться до завуча вашої школи.";
  }
  const info = await pool.query(
    `SELECT s.name, c.name AS city_name, r.name AS region_name, s.address
       FROM schools s
       JOIN cities c ON c.id = s.city_id
       JOIN regions r ON r.id = c.region_id
      WHERE s.id = $1`,
    [school.id]
  );
  const s = info.rows[0];
  let confirmed = !teacherScope(user);
  if (teacherScope(user)) {
    const t = await pool.query(
      "SELECT confirmed FROM teachers WHERE user_id = $1 ORDER BY id LIMIT 1",
      [user.id]
    );
    confirmed = t.rows[0]?.confirmed === true;
  }
  const lines = [
    `🏫 <b>${esc(s.name)}</b>`,
    `📍 ${esc(s.region_name)}, ${esc(s.city_name)}`,
  ];
  if (s.address) lines.push(`🗺 ${esc(s.address)}`);
  lines.push("");
  lines.push(confirmed ? "✅ Ваш статус вчителя підтверджено." : "⏳ Очікує підтвердження завучем.");
  return lines.join("\n");
}

// Аналітика вчителя (аналог сторінки «А��алітика»)
async function renderTeacherAnalytics(user) {
  const s = await teacherStats(user);
  const school = await getTeacherSchool(user);
  const f = teacherStudentFilter(user, school);
  const byClass = await pool.query(
    `SELECT COALESCE(class, '—') AS class, COUNT(*)::int AS c
       FROM students WHERE ${f.sql}
      GROUP BY class ORDER BY class`,
    f.val
  );
  const lines = [
    "*📈 Аналітика вчителя*",
    "",
    `🎓 Моїх учнів: ${s.students}`,
    `📝 Подано заявок: ${s.applications}`,
    `✅ Прийнято: ${s.accepted}`,
    `❌ Відхилено: ${s.rejected}`,
    `⏳ Очікують розгляду: ${s.pending}`,
    `🏅 Оцінено: ${s.scored}`,
    `📊 Середній бал: ${s.avgScore}`,
    "",
    "*Учні за класами:*",
  ];
  if (byClass.rowCount === 0) lines.push("• немає даних");
  for (const row of byClass.rows) lines.push(`• ${row.class}: ${row.c}`);
  return lines.join("\n");
}

// Список учнів як інлайн-кнопки для вибору при поданні заявки
async function renderTeacherStudentPicker(user, competitionId) {
  const school = await getTeacherSchool(user);
  const f = teacherStudentFilter(user, school);
  const r = await pool.query(
    `SELECT u.id AS user_id, u.email, p.full_name, st.class
       FROM students st
       JOIN users u ON u.id = st.user_id
       LEFT JOIN user_profiles p ON p.user_id = u.id
      WHERE ${f.sql}
      ORDER BY p.full_name NULLS LAST, u.email LIMIT 40`,
    f.val
  );
  if (r.rowCount === 0) {
    return { text: "У вас ще немає учнів. Спершу закріпіть учня в розділі «🎓 Мої учні».", keyboard: undefined };
  }
  const buttons = r.rows.map((s) => [
    Markup.button.callback(
      `${s.full_name || s.email}${s.class ? " — " + s.class : ""}`.slice(0, 60),
      `t:sub:s:${competitionId}:${s.user_id}`
    ),
  ]);
  return { text: "Оберіть учня, якого подаєте на конкурс:", keyboard: Markup.inlineKeyboard(buttons) };
}

// Вибір секції конкурсу при поданні (0 = без секції)
async function renderTeacherSectionPicker(competitionId, studentUserId) {
  const r = await pool.query(
    "SELECT id, name FROM competition_sections WHERE competition_id = $1 ORDER BY name",
    [competitionId]
  );
  const buttons = r.rows.map((s) => [
    Markup.button.callback(s.name.slice(0, 60), `t:sub:sec:${competitionId}:${studentUserId}:${s.id}`),
  ]);
  buttons.push([Markup.button.callback("Без секції", `t:sub:sec:${competitionId}:${studentUserId}:0`)]);
  return { text: "Оберіть секцію конкурсу:", keyboard: Markup.inlineKeyboard(buttons) };
}

// --- Обробники меню вчителя ---
async function requireTeacher(ctx) {
  const session = getSession(ctx.chat.id);
  if (!isTeacher(session)) {
    await ctx.reply("Цей розділ доступний лише вчителю.");
    return null;
  }
  return session;
}

bot.hears("🎓 Мої учні", async (ctx) => {
  const session = await requireTeacher(ctx);
  if (!session) return;
  const { text, keyboard } = await renderTeacherStudents(session.user);
  await ctx.reply(text, { parse_mode: "HTML", ...(keyboard || {}) });
});

bot.hears("📨 Подати учня", async (ctx) => {
  const session = await requireTeacher(ctx);
  if (!session) return;
  const { text, keyboard } = await renderTeacherCompetitions(session.user);
  await ctx.reply(text, { parse_mode: "HTML", ...(keyboard || {}) });
});

bot.hears("🏆 Усі конкурси", async (ctx) => {
  const session = await requireTeacher(ctx);
  if (!session) return;
  const { text, keyboard } = await renderTeacherCompetitions(session.user);
  await ctx.reply(text, { parse_mode: "HTML", ...(keyboard || {}) });
});

bot.hears("🎯 Мої конкурси", async (ctx) => {
  const session = await requireTeacher(ctx);
  if (!session) return;
  await ctx.reply(await renderTeacherMyCompetitions(session.user), { parse_mode: "Markdown" });
});

bot.hears("🏅 Результати учнів", async (ctx) => {
  const session = await requireTeacher(ctx);
  if (!session) return;
  await ctx.reply(await renderTeacherResults(session.user), { parse_mode: "Markdown" });
});

bot.hears("🏫 Школа", async (ctx) => {
  const session = await requireTeacher(ctx);
  if (!session) return;
  await ctx.reply(await renderTeacherSchool(session.user), { parse_mode: "HTML" });
});

// --- Інлайн-дії вчителя ---
// Запуск флоу закріплення учня (email → клас)
bot.action("t:sadd", async (ctx) => {
  const session = getSession(ctx.chat.id);
  if (!isTeacher(session)) return ctx.answerCbQuery("Немає доступу");
  const school = await getTeacherSchool(session.user);
  if (!school) return ctx.answerCbQuery("Вас не закріплено за школою", { show_alert: true });
  session.flow = { type: "add_teacher_student", stage: "email" };
  await ctx.answerCbQuery();
  await ctx.reply("➕ Введіть *email* учня (він має бути зареєстрований на платформі):", {
    parse_mode: "Markdown",
  });
});

// Відкріпити учня від себе (не видаляє зі школи)
bot.action(/^t:sdel:(\d+)$/, async (ctx) => {
  const session = getSession(ctx.chat.id);
  if (!isTeacher(session)) return ctx.answerCbQuery("Немає доступу");
  const id = parseInt(ctx.match[1], 10);
  const r = await pool.query(
    "UPDATE students SET teacher_id = NULL WHERE id = $1 AND teacher_id = $2 RETURNING id",
    [id, session.user.id]
  );
  if (r.rowCount === 0) return ctx.answerCbQuery("Учня не знайдено серед ваших", { show_alert: true });
  await ctx.answerCbQuery("Учня відкріплено");
  const { text, keyboard } = await renderTeacherStudents(session.user);
  await ctx.editMessageText(text, { parse_mode: "HTML", ...(keyboard || {}) });
});

// Крок 1 подання: обрано конкурс → показати учнів
bot.action(/^t:sub:c:(\d+)$/, async (ctx) => {
  const session = getSession(ctx.chat.id);
  if (!isTeacher(session)) return ctx.answerCbQuery("Немає доступу");
  const cid = parseInt(ctx.match[1], 10);
  const comp = await pool.query("SELECT status FROM competitions WHERE id = $1", [cid]);
  if (comp.rowCount === 0 || comp.rows[0].status !== "published") {
    return ctx.answerCbQuery("Конкурс недоступний для подання", { show_alert: true });
  }
  const { text, keyboard } = await renderTeacherStudentPicker(session.user, cid);
  await ctx.answerCbQuery();
  await ctx.reply(text, keyboard || {});
});

// Крок 2 подання: обрано учня → показати секції (або одразу назву, якщо секцій немає)
bot.action(/^t:sub:s:(\d+):(\d+)$/, async (ctx) => {
  const session = getSession(ctx.chat.id);
  if (!isTeacher(session)) return ctx.answerCbQuery("Немає доступу");
  const cid = parseInt(ctx.match[1], 10);
  const sid = parseInt(ctx.match[2], 10);
  const sections = await pool.query(
    "SELECT COUNT(*)::int AS c FROM competition_sections WHERE competition_id = $1",
    [cid]
  );
  await ctx.answerCbQuery();
  if (sections.rows[0].c === 0) {
    // Секцій немає — переходимо до вводу назви роботи
    session.flow = { type: "submit_app", competitionId: cid, studentId: sid, sectionId: null };
    return ctx.reply("Введіть *назву роботи* учня (або надішліть «-», щоб пропустити):", {
      parse_mode: "Markdown",
    });
  }
  const { text, keyboard } = await renderTeacherSectionPicker(cid, sid);
  await ctx.reply(text, keyboard || {});
});

// Крок 3 подання: обрано секцію → запит назви роботи
bot.action(/^t:sub:sec:(\d+):(\d+):(\d+)$/, async (ctx) => {
  const session = getSession(ctx.chat.id);
  if (!isTeacher(session)) return ctx.answerCbQuery("Немає доступу");
  const cid = parseInt(ctx.match[1], 10);
  const sid = parseInt(ctx.match[2], 10);
  const secId = parseInt(ctx.match[3], 10) || null;
  session.flow = { type: "submit_app", competitionId: cid, studentId: sid, sectionId: secId };
  await ctx.answerCbQuery();
  await ctx.reply("Введіть *назву роботи* учня (або надішліть «-», щоб пропустити):", {
    parse_mode: "Markdown",
  });
});

// Обробка текстових флоу вчителя (закріплення учня, подання заявки)
async function handleTeacherFlow(ctx, session, text) {
  const flow = session.flow;

  if (flow.type === "add_teacher_student") {
    const school = await getTeacherSchool(session.user);
    if (!school) {
      session.flow = null;
      return ctx.reply("Вас не закріплено за школою.");
    }
    if (flow.stage === "email") {
      if (!isValidEmail(text)) return ctx.reply("❌ Некоректний email. Введіть ще раз:");
      const user = await findUserByEmail(text);
      if (!user) return ctx.reply("❌ Користувача з таким email не знайдено. Введіть ще раз:");
      flow.userId = user.id;
      flow.stage = "class";
      return ctx.reply("Введіть *клас* учня (або надішліть «-», щоб пропустити):", {
        parse_mode: "Markdown",
      });
    }
    if (flow.stage === "class") {
      const klass = text === "-" ? null : text;
      const existing = await pool.query(
        "SELECT id FROM students WHERE user_id = $1 AND school_id = $2",
        [flow.userId, school.id]
      );
      if (existing.rowCount > 0) {
        await pool.query(
          "UPDATE students SET teacher_id = $1, class = COALESCE($2, class) WHERE id = $3",
          [session.user.id, klass, existing.rows[0].id]
        );
      } else {
        await pool.query(
          "INSERT INTO students (user_id, school_id, class, teacher_id) VALUES ($1,$2,$3,$4)",
          [flow.userId, school.id, klass, session.user.id]
        );
      }
      await pool.query("UPDATE users SET role = 'student' WHERE id = $1 AND role = 'guest'", [flow.userId]);
      session.flow = null;
      await ctx.reply("✅ Учня закріплено за вами.");
      const { text: t, keyboard } = await renderTeacherStudents(session.user);
      return ctx.reply(t, { parse_mode: "HTML", ...(keyboard || {}) });
    }
  }

  if (flow.type === "submit_app") {
    // Перевірка, що учень закріплений за вчителем (admin/system — пропускаємо)
    if (teacherScope(session.user)) {
      const own = await pool.query(
        "SELECT id FROM students WHERE user_id = $1 AND teacher_id = $2",
        [flow.studentId, session.user.id]
      );
      if (own.rowCount === 0) {
        session.flow = null;
        return ctx.reply("Цей учень не закріплений за вами.");
      }
    }
    const comp = await pool.query("SELECT status FROM competitions WHERE id = $1", [flow.competitionId]);
    if (comp.rowCount === 0 || comp.rows[0].status !== "published") {
      session.flow = null;
      return ctx.reply("Подання можливе лише до опублікованих конкурсів.");
    }
    const title = text === "-" ? null : text.trim() || null;
    const ins = await pool.query(
      `INSERT INTO applications (competition_id, student_id, section_id, title, status)
       VALUES ($1,$2,$3,$4,'submitted') RETURNING id`,
      [flow.competitionId, flow.studentId, flow.sectionId, title]
    );
    session.flow = null;
    return ctx.reply(`✅ Заявку подано (заявка #${ins.rows[0].id}).`, keyboardFor(session.user));
  }

  // Невідомий флоу — скидаємо
  session.flow = null;
  return ctx.reply("Скористайтеся меню нижче.", keyboardFor(session.user));
}

// ============================================================================
//  ПАНЕЛЬ УЧНЯ В БОТІ
//  Повністю відтворює можливості веб-панелі учня (src/server.js):
//  перегляд опублікованих конкурсів, подання власної заявки (конкурс →
//  секція → назва роботи), мої заявки (з відкликанням), результати,
//  дипломи, моя школа/вчитель, статистика. Учень працює лише зі своїми
//  даними; admin/system мають доступ як привілейовані ролі.
// ============================================================================

// Зведена статистика учня (аналог GET /api/student/stats)
async function studentStats(user) {
  const uid = user.id;
  const [apps, accepted, rejected, pending, scored, avg, diplomas] = await Promise.all([
    pool.query("SELECT COUNT(*)::int AS c FROM applications WHERE student_id = $1", [uid]),
    pool.query("SELECT COUNT(*)::int AS c FROM applications WHERE student_id = $1 AND status = 'accepted'", [uid]),
    pool.query("SELECT COUNT(*)::int AS c FROM applications WHERE student_id = $1 AND status = 'rejected'", [uid]),
    pool.query("SELECT COUNT(*)::int AS c FROM applications WHERE student_id = $1 AND status = 'submitted'", [uid]),
    pool.query(
      `SELECT COUNT(DISTINCT r.application_id)::int AS c FROM results r
        WHERE r.application_id IN (SELECT id FROM applications WHERE student_id = $1)`,
      [uid]
    ),
    pool.query(
      `SELECT COALESCE(ROUND(AVG(r.score), 2), 0) AS avg FROM results r
        WHERE r.application_id IN (SELECT id FROM applications WHERE student_id = $1)`,
      [uid]
    ),
    pool.query("SELECT COUNT(*)::int AS c FROM diplomas WHERE student_id = $1", [uid]),
  ]);
  return {
    applications: apps.rows[0].c,
    accepted: accepted.rows[0].c,
    rejected: rejected.rows[0].c,
    pending: pending.rows[0].c,
    scored: scored.rows[0].c,
    avgScore: Number(avg.rows[0].avg),
    diplomas: diplomas.rows[0].c,
  };
}

async function studentStatsText(user) {
  const s = await studentStats(user);
  return [
    "*📊 Моя статистика*",
    "",
    `📝 Подано заявок: ${s.applications}`,
    `✅ Прийнято: ${s.accepted}`,
    `❌ Відхилено: ${s.rejected}`,
    `⏳ Очікують розгляду: ${s.pending}`,
    `🏅 Оцінено: ${s.scored}`,
    `📈 Середній бал: ${s.avgScore}`,
    `🎓 Дипломів: ${s.diplomas}`,
  ].join("\n");
}

// Опубліковані конкурси з позначкою, чи учень уже подав заявку
// (аналог GET /api/student/competitions)
async function renderStudentCompetitions(user) {
  const r = await pool.query(
    `SELECT c.id, c.title, c.starts_at, c.ends_at,
            (SELECT COUNT(*)::int FROM competition_sections s WHERE s.competition_id = c.id) AS sections,
            EXISTS (SELECT 1 FROM applications a WHERE a.competition_id = c.id AND a.student_id = $1) AS applied
       FROM competitions c
      WHERE c.status = 'published'
      ORDER BY c.starts_at NULLS LAST, c.created_at DESC LIMIT 30`,
    [user.id]
  );
  const lines = [`<b>🏆 Конкурси</b> — опубліковано: ${r.rowCount}`, ""];
  const buttons = [];
  if (r.rowCount === 0) lines.push("Наразі немає опублікованих конкурсів.");
  for (const c of r.rows) {
    lines.push(
      `• #${c.id} <b>${esc(c.title)}</b> — секцій: ${c.sections}` +
        (c.applied ? " · ✅ подано" : "")
    );
    if (!c.applied) {
      buttons.push([Markup.button.callback(`📝 Подати — ${c.title}`.slice(0, 60), `s:sub:c:${c.id}`)]);
    }
  }
  return { text: lines.join("\n"), keyboard: Markup.inlineKeyboard(buttons) };
}

// Мої заявки з можливістю відкликати ті, що на розгляді
// (аналог GET /api/student/applications)
async function renderStudentApplications(user) {
  const r = await pool.query(
    `SELECT a.id, a.title, a.status, a.created_at,
            c.title AS competition_title,
            sec.name AS section_name,
            (SELECT ROUND(AVG(res.score), 2) FROM results res WHERE res.application_id = a.id) AS score
       FROM applications a
       JOIN competitions c ON c.id = a.competition_id
       LEFT JOIN competition_sections sec ON sec.id = a.section_id
      WHERE a.student_id = $1
      ORDER BY a.created_at DESC LIMIT 30`,
    [user.id]
  );
  const lines = [`<b>📄 Мої заявки</b> — всього: ${r.rowCount}`, ""];
  const buttons = [];
  if (r.rowCount === 0) lines.push("Ви ще не подавали заявок.");
  for (const a of r.rows) {
    const status = APP_STATUS_LABELS[a.status] || a.status;
    lines.push(
      `• #${a.id} <b>${esc(a.competition_title)}</b>` +
        (a.section_name ? ` (${esc(a.section_name)})` : "") +
        `\n  статус: <i>${esc(status)}</i> · бал: <b>${a.score ?? "—"}</b>`
    );
    if (a.status === "submitted") {
      buttons.push([Markup.button.callback(`🗑 Відкликати #${a.id}`, `s:adel:${a.id}`)]);
    }
  }
  return { text: lines.join("\n"), keyboard: Markup.inlineKeyboard(buttons) };
}

// Результати заявок учня (аналог GET /api/student/results)
async function renderStudentResults(user) {
  const r = await pool.query(
    `SELECT a.id AS application_id, a.title, a.status,
            c.title AS competition_title,
            sec.name AS section_name,
            res.score, res.comment,
            jp.full_name AS judge_name
       FROM applications a
       JOIN competitions c ON c.id = a.competition_id
       LEFT JOIN competition_sections sec ON sec.id = a.section_id
       LEFT JOIN results res ON res.application_id = a.id
       LEFT JOIN user_profiles jp ON jp.user_id = res.judge_id
      WHERE a.student_id = $1
      ORDER BY a.created_at DESC LIMIT 20`,
    [user.id]
  );
  if (r.rowCount === 0) return "🏅 Поки що немає результатів.";
  const lines = ["*🏅 Мої результати*", ""];
  for (const row of r.rows) {
    const status = APP_STATUS_LABELS[row.status] || row.status;
    lines.push(
      `• ${row.competition_title}` +
        (row.section_name ? ` (${row.section_name})` : "") +
        `\n  статус: _${status}_ · бал: *${row.score ?? "—"}*` +
        (row.judge_name ? ` · журі: ${row.judge_name}` : "") +
        (row.comment ? `\n  💬 ${row.comment}` : "")
    );
  }
  return lines.join("\n");
}

// Дипломи учня (аналог GET /api/student/diplomas)
async function renderStudentDiplomas(user) {
  const r = await pool.query(
    `SELECT d.id, d.place, d.score, d.file_url, d.issued_at,
            c.title AS competition_title
       FROM diplomas d
       JOIN competitions c ON c.id = d.competition_id
      WHERE d.student_id = $1
      ORDER BY d.issued_at DESC LIMIT 20`,
    [user.id]
  );
  if (r.rowCount === 0) return "🎓 У вас поки немає дипломів.";
  const lines = ["*🎓 Мої дипломи*", ""];
  for (const d of r.rows) {
    lines.push(
      `• ${d.competition_title}` +
        (d.place ? ` — ${d.place} місце` : "") +
        (d.score != null ? ` �� бал ${d.score}` : "")
    );
    if (d.file_url) lines.push(`  🔗 ${(process.env.APP_URL || "").replace(/\/$/, "")}${d.file_url}`);
  }
  return lines.join("\n");
}

// Моя школа + вчитель (аналог GET /api/student/me)
async function renderStudentSchool(user) {
  const r = await pool.query(
    `SELECT st.class,
            s.name AS school_name, c.name AS city_name, reg.name AS region_name,
            tp.full_name AS teacher_name
       FROM students st
       LEFT JOIN schools s ON s.id = st.school_id
       LEFT JOIN cities c ON c.id = s.city_id
       LEFT JOIN regions reg ON reg.id = c.region_id
       LEFT JOIN user_profiles tp ON tp.user_id = st.teacher_id
      WHERE st.user_id = $1
      ORDER BY st.id LIMIT 1`,
    [user.id]
  );
  if (r.rowCount === 0) {
    return "🏫 Вас ще не закріплено за школою. Зверніться до вчителя або завуча вашої школи.";
  }
  const info = r.rows[0];
  const lines = [`🏫 <b>${esc(info.school_name || "Школу не визначено")}</b>`];
  if (info.region_name || info.city_name) {
    lines.push(`📍 ${esc([info.region_name, info.city_name].filter(Boolean).join(", "))}`);
  }
  if (info.class) lines.push(`📚 Клас: ${esc(info.class)}`);
  lines.push(`👨‍🏫 Вчитель: ${esc(info.teacher_name || "не призначено")}`);
  return lines.join("\n");
}

// Вибір секції конкурсу при поданні власної заявки учнем (0 = без секції)
async function renderStudentSectionPicker(competitionId) {
  const r = await pool.query(
    "SELECT id, name FROM competition_sections WHERE competition_id = $1 ORDER BY name",
    [competitionId]
  );
  const buttons = r.rows.map((s) => [
    Markup.button.callback(s.name.slice(0, 60), `s:sub:sec:${competitionId}:${s.id}`),
  ]);
  buttons.push([Markup.button.callback("Без секції", `s:sub:sec:${competitionId}:0`)]);
  return { text: "Оберіть секцію конкурсу:", keyboard: Markup.inlineKeyboard(buttons) };
}

// --- Обробники меню учня ---
async function requireStudent(ctx) {
  const session = getSession(ctx.chat.id);
  if (!isStudent(session)) {
    await ctx.reply("Цей розділ доступний лише учню.");
    return null;
  }
  return session;
}

bot.hears("🏆 Доступні конкурси", async (ctx) => {
  const session = await requireStudent(ctx);
  if (!session) return;
  const { text, keyboard } = await renderStudentCompetitions(session.user);
  await ctx.reply(text, { parse_mode: "HTML", ...(keyboard || {}) });
});

bot.hears("📝 Подати заявку", async (ctx) => {
  const session = await requireStudent(ctx);
  if (!session) return;
  const { text, keyboard } = await renderStudentCompetitions(session.user);
  await ctx.reply(text, { parse_mode: "HTML", ...(keyboard || {}) });
});

bot.hears("📄 Мої заявки", async (ctx) => {
  const session = await requireStudent(ctx);
  if (!session) return;
  const { text, keyboard } = await renderStudentApplications(session.user);
  await ctx.reply(text, { parse_mode: "HTML", ...(keyboard || {}) });
});

bot.hears("🏅 Мої результати", async (ctx) => {
  const session = await requireStudent(ctx);
  if (!session) return;
  await ctx.reply(await renderStudentResults(session.user), { parse_mode: "Markdown" });
});

bot.hears("🎓 Мої дипломи", async (ctx) => {
  const session = await requireStudent(ctx);
  if (!session) return;
  await ctx.reply(await renderStudentDiplomas(session.user), { parse_mode: "Markdown" });
});

bot.hears("🏫 Моя школа", async (ctx) => {
  const session = await requireStudent(ctx);
  if (!session) return;
  await ctx.reply(await renderStudentSchool(session.user), { parse_mode: "HTML" });
});

// --- Інлайн-дії учня ---
// Крок 1 подання: обрано конкурс → секції (або одразу назва роботи, якщо секцій немає)
bot.action(/^s:sub:c:(\d+)$/, async (ctx) => {
  const session = getSession(ctx.chat.id);
  if (!isStudent(session)) return ctx.answerCbQuery("Немає доступу");
  const cid = parseInt(ctx.match[1], 10);
  const comp = await pool.query("SELECT status FROM competitions WHERE id = $1", [cid]);
  if (comp.rowCount === 0 || comp.rows[0].status !== "published") {
    return ctx.answerCbQuery("Конкурс недоступний для подання", { show_alert: true });
  }
  const dup = await pool.query(
    "SELECT id FROM applications WHERE competition_id = $1 AND student_id = $2",
    [cid, session.user.id]
  );
  if (dup.rowCount > 0) {
    return ctx.answerCbQuery("Ви вже подали заявку на цей конкурс", { show_alert: true });
  }
  const sections = await pool.query(
    "SELECT COUNT(*)::int AS c FROM competition_sections WHERE competition_id = $1",
    [cid]
  );
  await ctx.answerCbQuery();
  if (sections.rows[0].c === 0) {
    session.flow = { type: "student_submit_app", competitionId: cid, sectionId: null };
    return ctx.reply("Введіть *назву роботи* (або надішліть «-», щоб пропустити):", {
      parse_mode: "Markdown",
    });
  }
  const { text, keyboard } = await renderStudentSectionPicker(cid);
  await ctx.reply(text, keyboard || {});
});

// Крок 2 подання: обрано секцію → запит назви роботи
bot.action(/^s:sub:sec:(\d+):(\d+)$/, async (ctx) => {
  const session = getSession(ctx.chat.id);
  if (!isStudent(session)) return ctx.answerCbQuery("Немає доступу");
  const cid = parseInt(ctx.match[1], 10);
  const secId = parseInt(ctx.match[2], 10) || null;
  session.flow = { type: "student_submit_app", competitionId: cid, sectionId: secId };
  await ctx.answerCbQuery();
  await ctx.reply("Введіть *назву роботи* (або надішліть «-», щоб пропустити):", {
    parse_mode: "Markdown",
  });
});

// Відкликати власну заявку (лише поки на розгляді)
bot.action(/^s:adel:(\d+)$/, async (ctx) => {
  const session = getSession(ctx.chat.id);
  if (!isStudent(session)) return ctx.answerCbQuery("Немає доступу");
  const id = parseInt(ctx.match[1], 10);
  const own = await pool.query(
    "SELECT id, status FROM applications WHERE id = $1 AND student_id = $2",
    [id, session.user.id]
  );
  if (own.rowCount === 0) return ctx.answerCbQuery("Заявку не знайдено", { show_alert: true });
  if (own.rows[0].status !== "submitted") {
    return ctx.answerCbQuery("Відкликати можна лише заявку на розгляді", { show_alert: true });
  }
  await pool.query("DELETE FROM applications WHERE id = $1", [id]);
  await ctx.answerCbQuery("Заявку відкликано");
  const { text, keyboard } = await renderStudentApplications(session.user);
  await ctx.editMessageText(text, { parse_mode: "HTML", ...(keyboard || {}) });
});

// Обробка текстового флоу учня (подання власної заявки)
async function handleStudentFlow(ctx, session, text) {
  const flow = session.flow;
  if (flow.type !== "student_submit_app") {
    session.flow = null;
    return ctx.reply("Скористайтеся меню нижче.", keyboardFor(session.user));
  }
  const comp = await pool.query("SELECT status FROM competitions WHERE id = $1", [flow.competitionId]);
  if (comp.rowCount === 0 || comp.rows[0].status !== "published") {
    session.flow = null;
    return ctx.reply("Подання можливе лише до опублікованих конкурсів.");
  }
  const dup = await pool.query(
    "SELECT id FROM applications WHERE competition_id = $1 AND student_id = $2",
    [flow.competitionId, session.user.id]
  );
  if (dup.rowCount > 0) {
    session.flow = null;
    return ctx.reply("Ви вже подали заявку на цей конкурс.");
  }
  const title = text === "-" ? null : text.trim() || null;
  const ins = await pool.query(
    `INSERT INTO applications (competition_id, student_id, section_id, title, status)
     VALUES ($1,$2,$3,$4,'submitted') RETURNING id`,
    [flow.competitionId, session.user.id, flow.sectionId, title]
  );
  session.flow = null;
  return ctx.reply(`✅ Заявку подано (заявка #${ins.rows[0].id}).`, keyboardFor(session.user));
}

// ============================================================================
//  ПАНЕЛЬ ЖУРІ В БОТІ
//  Повністю відтворює можливості веб-панелі журі (src/server.js /api/jury/*):
//  перегляд призначених конкурсів, оцінювання заявок (бал 0–100 + коментар),
//  перегляд відповідей і файлів заявок, статистика. Журі працює лише зі
//  своїми конкурсами; admin/system мають доступ як привілейовані ролі.
// ============================================================================

// Зведена статистика судді (аналог GET /api/jury/stats)
async function juryStats(user) {
  const privileged = juryPrivileged(user);
  const uid = user.id;
  const [competitions, applications, scored, avg] = await Promise.all([
    privileged
      ? pool.query("SELECT COUNT(*)::int AS c FROM competitions")
      : pool.query("SELECT COUNT(*)::int AS c FROM competition_judges WHERE user_id = $1", [uid]),
    privileged
      ? pool.query("SELECT COUNT(*)::int AS c FROM applications")
      : pool.query(
          `SELECT COUNT(*)::int AS c FROM applications a
            WHERE a.competition_id IN (
              SELECT competition_id FROM competition_judges WHERE user_id = $1
            )`,
          [uid]
        ),
    pool.query("SELECT COUNT(DISTINCT application_id)::int AS c FROM results WHERE judge_id = $1", [uid]),
    pool.query("SELECT COALESCE(ROUND(AVG(score)::numeric, 1), 0) AS a FROM results WHERE judge_id = $1", [uid]),
  ]);
  const totalApps = applications.rows[0].c;
  const scoredCount = scored.rows[0].c;
  return {
    competitions: competitions.rows[0].c,
    applications: totalApps,
    scored: scoredCount,
    pending: Math.max(0, totalApps - scoredCount),
    avgScore: avg.rows[0].a,
  };
}

async function juryStatsText(user) {
  const s = await juryStats(user);
  return [
    "*📊 Статистика журі*",
    "",
    `⚖️ Моїх конкурсів: ${s.competitions}`,
    `📝 Усього заявок: ${s.applications}`,
    `⭐ Оцінено: ${s.scored}`,
    `⏳ Очікують оцінки: ${s.pending}`,
    `📈 Середній бал: ${s.avgScore}`,
  ].join("\n");
}

// Чи призначено суддю до конкурсу (admin/system — завжди).
async function juryAssignedTo(user, competitionId) {
  if (juryPrivileged(user)) return true;
  const r = await pool.query(
    "SELECT 1 FROM competition_judges WHERE competition_id = $1 AND user_id = $2",
    [competitionId, user.id]
  );
  return r.rowCount > 0;
}

// Конкурси, до яких призначено суддю (аналог GET /api/jury/competitions)
async function renderJuryCompetitions(user) {
  const privileged = juryPrivileged(user);
  const r = await pool.query(
    `SELECT c.id, c.title,
            (SELECT COUNT(*)::int FROM applications a WHERE a.competition_id = c.id) AS applications,
            (SELECT COUNT(DISTINCT res.application_id)::int
               FROM results res
               JOIN applications a ON a.id = res.application_id
              WHERE a.competition_id = c.id AND res.judge_id = $1) AS scored
       FROM competitions c
      ${privileged ? "" : "JOIN competition_judges cj ON cj.competition_id = c.id AND cj.user_id = $1"}
      ORDER BY c.created_at DESC LIMIT 30`,
    [user.id]
  );
  const header = `<b>⚖️ Мої конкурси</b> — призначено: ${r.rowCount}`;
  const lines = [header, ""];
  const buttons = [];
  if (r.rowCount === 0) {
    lines.push("Вас ще не призначено до конкурсів. Зачекайте, поки методист додасть вас до складу журі.");
  }
  for (const c of r.rows) {
    lines.push(
      `• #${c.id} <b>${esc(c.title)}</b> — заявок: ${c.applications}, оцінено: ${c.scored}/${c.applications}`
    );
    buttons.push([Markup.button.callback(`⭐ Оцінювати — ${c.title}`.slice(0, 60), `j:c:${c.id}`)]);
  }
  return { text: lines.join("\n"), keyboard: buttons.length ? Markup.inlineKeyboard(buttons) : undefined };
}

// Заявки конкурсу для оцінювання (аналог GET /api/jury/competitions/:id/applications)
async function renderJuryApplications(user, competitionId) {
  const r = await pool.query(
    `SELECT a.id, a.title, a.status,
            sp.full_name AS student_name,
            s.name AS section_name,
            (SELECT res.score FROM results res
               WHERE res.application_id = a.id AND res.judge_id = $2
               ORDER BY res.created_at DESC LIMIT 1) AS my_score
       FROM applications a
       LEFT JOIN user_profiles sp ON sp.user_id = a.student_id
       LEFT JOIN competition_sections s ON s.id = a.section_id
      WHERE a.competition_id = $1
      ORDER BY a.created_at DESC LIMIT 40`,
    [competitionId, user.id]
  );
  const comp = await pool.query("SELECT title FROM competitions WHERE id = $1", [competitionId]);
  const title = comp.rows[0]?.title || `конкурс #${competitionId}`;
  const lines = [`<b>⭐ Оцінювання — ${esc(title)}</b>`, ""];
  const buttons = [];
  if (r.rowCount === 0) lines.push("У цьому конкурсі ще немає заявок.");
  for (const a of r.rows) {
    const scored = a.my_score != null;
    lines.push(
      `• #${a.id} <b>${esc(a.title || "Без назви")}</b>` +
        (a.student_name ? ` — ${esc(a.student_name)}` : "") +
        (a.section_name ? ` (${esc(a.section_name)})` : "") +
        `\n  ${scored ? `✅ ваш бал: <b>${a.my_score}</b>` : "⏳ не оцінено"}`
    );
    buttons.push([
      Markup.button.callback(`${scored ? "✏️ Змінити" : "⭐ Оцінити"} #${a.id}`, `j:a:${a.id}:${competitionId}`),
    ]);
  }
  buttons.push([Markup.button.callback("⬅️ До конкурсів", "j:comps")]);
  return { text: lines.join("\n"), keyboard: Markup.inlineKeyboard(buttons) };
}

// Детальна картка заявки з відповідями та файлами (перед виставленням балу)
async function renderJuryApplicationDetail(user, appId) {
  const r = await pool.query(
    `SELECT a.id, a.title, a.data_json, a.competition_id,
            sp.full_name AS student_name, s.name AS section_name,
            (SELECT res.score FROM results res
               WHERE res.application_id = a.id AND res.judge_id = $2
               ORDER BY res.created_at DESC LIMIT 1) AS my_score,
            (SELECT res.comment FROM results res
               WHERE res.application_id = a.id AND res.judge_id = $2
               ORDER BY res.created_at DESC LIMIT 1) AS my_comment
       FROM applications a
       LEFT JOIN user_profiles sp ON sp.user_id = a.student_id
       LEFT JOIN competition_sections s ON s.id = a.section_id
      WHERE a.id = $1`,
    [appId, user.id]
  );
  if (r.rowCount === 0) return null;
  const a = r.rows[0];
  const files = await pool.query(
    "SELECT file_url FROM application_files WHERE application_id = $1 ORDER BY id",
    [appId]
  );
  const lines = [
    `<b>📄 Заявка #${a.id}</b>`,
    `Робота: <b>${esc(a.title || "Без назви")}</b>`,
    `Учасник: ${esc(a.student_name || "—")}`,
  ];
  if (a.section_name) lines.push(`Секція: ${esc(a.section_name)}`);
  const entries = a.data_json && typeof a.data_json === "object" ? Object.entries(a.data_json) : [];
  if (entries.length) {
    lines.push("", "<b>Відповіді:</b>");
    for (const [k, v] of entries) lines.push(`• ${esc(k)}: ${esc(v) || "—"}`);
  }
  const base = (process.env.APP_URL || "").replace(/\/$/, "");
  if (files.rowCount) {
    lines.push("", "<b>Файли:</b>");
    for (const f of files.rows) lines.push(`🔗 ${base}${f.file_url}`);
  }
  if (a.my_score != null) {
    lines.push("", `Поточний бал: <b>${a.my_score}</b>${a.my_comment ? ` · 💬 ${esc(a.my_comment)}` : ""}`);
  }
  return { app: a, text: lines.join("\n") };
}

// --- Обробники меню журі ---
async function requireJury(ctx) {
  const session = getSession(ctx.chat.id);
  if (!isJury(session)) {
    await ctx.reply("Цей розділ доступний лише журі.");
    return null;
  }
  return session;
}

bot.hears("⚖️ Мої конкурси", async (ctx) => {
  const session = await requireJury(ctx);
  if (!session) return;
  const { text, keyboard } = await renderJuryCompetitions(session.user);
  await ctx.reply(text, { parse_mode: "HTML", ...(keyboard || {}) });
});

bot.hears("⭐ Оцінювання", async (ctx) => {
  const session = await requireJury(ctx);
  if (!session) return;
  const { text, keyboard } = await renderJuryCompetitions(session.user);
  await ctx.reply(text, { parse_mode: "HTML", ...(keyboard || {}) });
});

// --- Інлайн-дії журі ---
bot.action("j:comps", async (ctx) => {
  const session = getSession(ctx.chat.id);
  if (!isJury(session)) return ctx.answerCbQuery("Немає доступу");
  const { text, keyboard } = await renderJuryCompetitions(session.user);
  await ctx.answerCbQuery();
  await ctx.editMessageText(text, { parse_mode: "HTML", ...(keyboard || {}) });
});

// Обрано конкурс → список заявок для оцінювання
bot.action(/^j:c:(\d+)$/, async (ctx) => {
  const session = getSession(ctx.chat.id);
  if (!isJury(session)) return ctx.answerCbQuery("Немає доступу");
  const cid = parseInt(ctx.match[1], 10);
  if (!(await juryAssignedTo(session.user, cid))) {
    return ctx.answerCbQuery("Вас не призначено до цього конкурсу", { show_alert: true });
  }
  const { text, keyboard } = await renderJuryApplications(session.user, cid);
  await ctx.answerCbQuery();
  await ctx.editMessageText(text, { parse_mode: "HTML", ...(keyboard || {}) });
});

// Обрано заявку → показ деталей і запит балу
bot.action(/^j:a:(\d+):(\d+)$/, async (ctx) => {
  const session = getSession(ctx.chat.id);
  if (!isJury(session)) return ctx.answerCbQuery("Немає доступу");
  const appId = parseInt(ctx.match[1], 10);
  const compId = parseInt(ctx.match[2], 10);
  if (!(await juryAssignedTo(session.user, compId))) {
    return ctx.answerCbQuery("Немає доступу", { show_alert: true });
  }
  const detail = await renderJuryApplicationDetail(session.user, appId);
  if (!detail) return ctx.answerCbQuery("Заявку не знайдено", { show_alert: true });
  session.flow = { type: "jury_score", applicationId: appId, competitionId: compId };
  await ctx.answerCbQuery();
  await ctx.reply(
    `${detail.text}\n\n✍️ Надішліть <b>бал (0–100)</b> і, за бажанням, коментар одним повідомленням.\n` +
      `Напр.: <code>87</code> або <code>87 чудова робота</code>.`,
    { parse_mode: "HTML" }
  );
});

// Обробка текстового флоу журі (виставлення балу)
async function handleJuryFlow(ctx, session, text) {
  const flow = session.flow;
  if (flow.type !== "jury_score") {
    session.flow = null;
    return ctx.reply("Скористайтеся меню нижче.", keyboardFor(session.user));
  }
  const raw = text.trim();
  const firstToken = raw.split(/\s+/)[0] || "";
  const score = Number(firstToken.replace(",", "."));
  const comment = raw.slice(firstToken.length).trim() || null;
  if (!Number.isFinite(score) || score < 0 || score > 100) {
    return ctx.reply(
      "❌ Бал має бути числом у межах 0–100. Спробуйте ще раз (напр.: <code>87</code> або <code>87 гарна робота</code>):",
      { parse_mode: "HTML" }
    );
  }
  const a = await pool.query("SELECT id, competition_id FROM applications WHERE id = $1", [flow.applicationId]);
  if (a.rowCount === 0) {
    session.flow = null;
    return ctx.reply("Заявку не знайдено.", keyboardFor(session.user));
  }
  if (!(await juryAssignedTo(session.user, a.rows[0].competition_id))) {
    session.flow = null;
    return ctx.reply("Вас не призначено до цього конкурсу.", keyboardFor(session.user));
  }
  // Upsert: оновлюємо наявний бал або створюємо новий
  const existing = await pool.query(
    "SELECT id FROM results WHERE application_id = $1 AND judge_id = $2 ORDER BY created_at DESC LIMIT 1",
    [flow.applicationId, session.user.id]
  );
  if (existing.rowCount > 0) {
    await pool.query(
      "UPDATE results SET score = $2, comment = $3, created_at = now() WHERE id = $1",
      [existing.rows[0].id, score, comment]
    );
  } else {
    await pool.query(
      "INSERT INTO results (application_id, judge_id, score, comment) VALUES ($1,$2,$3,$4)",
      [flow.applicationId, session.user.id, score, comment]
    );
  }
  const compId = flow.competitionId || a.rows[0].competition_id;
  session.flow = null;
  await ctx.reply(
    `✅ ${existing.rowCount > 0 ? "Бал оновлено" : "Бал збережено"}: *${score}*` +
      (comment ? `\n💬 ${comment}` : ""),
    { parse_mode: "Markdown" }
  );
  const { text: listText, keyboard } = await renderJuryApplications(session.user, compId);
  return ctx.reply(listText, { parse_mode: "HTML", ...(keyboard || {}) });
}

// Головний обробник тексту — керує кроками авторизації
bot.on("text", async (ctx) => {
  const session = getSession(ctx.chat.id);
  const text = (ctx.message.text || "").trim();

  // Пропускаємо команди/кнопки — вони обробляються вище
  if (text.startsWith("/")) return;

  try {
    // Активний багатокроковий флоу (методист/завуч)
    if (session.step === "authorized" && session.flow) {
      const flowType = session.flow.type;
      if (flowType === "add_teacher" || flowType === "add_student") {
        return await handleZavuchFlow(ctx, session, text);
      }
      if (flowType === "add_teacher_student" || flowType === "submit_app") {
        return await handleTeacherFlow(ctx, session, text);
      }
      if (flowType === "student_submit_app") {
        return await handleStudentFlow(ctx, session, text);
      }
      if (flowType === "jury_score") {
        return await handleJuryFlow(ctx, session, text);
      }
      return await handleMethodistFlow(ctx, session, text);
    }

    if (session.step === "await_email") {
      if (!isValidEmail(text)) {
        return ctx.reply("❌ Некоректний email. Спробуйте ще раз:");
      }
      session.email = text.toLowerCase();
      session.step = "await_password";
      return ctx.reply("🔒 Тепер введіть *пароль*:", { parse_mode: "Markdown" });
    }

    if (session.step === "await_password") {
      const password = text;
      // Прибираємо повідомлення з парол��м задля безпеки
      ctx.deleteMessage(ctx.message.message_id).catch(() => {});

      const result = await authenticate(session.email, password);
      if (!result.ok) {
        session.step = "await_email";
        session.email = null;
        return ctx.reply(`❌ ${result.error}\n\nВведіть email ще раз:`);
      }

      session.step = "authorized";
      session.user = result.user;

      const header = await buildProfileHeader(result.user);
      const details = await buildRoleDetails(result.user);
      return ctx.reply(`${header}\n\n${details}`, {
        parse_mode: "Markdown",
        ...keyboardFor(result.user),
      });
    }

    // Не в процесі входу
    if (session.step === "authorized") {
      return ctx.reply("Скористайтеся меню нижче або командою /start.", keyboardFor(session.user));
    }

    return ctx.reply("Натисніть /start, щоб увійти.");
  } catch (err) {
    console.error("[v0] Помилка обробки повідомлення:", err.message);
    return ctx.reply("⚠️ Сталася помилка. Спробуйте пізніше.");
  }
});

// ----------------------------------------------------------------------------
//  Запуск
// ----------------------------------------------------------------------------
async function main() {
  // 1) Перевірка з'єднання з базою
  try {
    await pool.query("SELECT 1");
    console.log("[v0] Підключення до бази даних успішне.");
  } catch (err) {
    console.error(
      "[v0] Не вдалося підключитися до бази даних. Перевірте DATABASE_URL у файлі .env.\n",
      err
    );
    process.exit(1);
  }

  // 2) Перевірка, що токен дійсний (getMe)
  try {
    const me = await bot.telegram.getMe();
    console.log(`[v0] Токен дійсний. Бот: @${me.username}`);
  } catch (err) {
    console.error(
      "[v0] Невірний TELEGRAM_BOT_TOKEN. Перевірте токен від @BotFather у файлі .env.\n",
      err
    );
    process.exit(1);
  }

  // 3) Запуск polling.
  //    bot.launch() у Telegraf блокує виконання, тому НЕ використовуємо await —
  //    інакше повідомлення про старт нижче не з'явиться.
  bot.launch();
  console.log("[v0] Telegram-бот VARTA запущено. Напишіть боту /start у Telegram.");
}

main().catch((err) => {
  console.error("[v0] Не вдалося запустити бота:", err);
  process.exit(1);
});

// Коректне завершення
process.once("SIGINT", () => bot.stop("SIGINT"));
process.once("SIGTERM", () => bot.stop("SIGTERM"));
