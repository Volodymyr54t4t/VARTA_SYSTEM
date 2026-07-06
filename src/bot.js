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

// Обирає меню відповідно до ролі користувача.
function keyboardFor(user) {
  if (ADMIN_ROLES.includes(user.role)) return adminMenuKeyboard;
  if (user.role === "methodist") return methodistMenuKeyboard;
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
    "👋 Вітаю у боті платформи *VARTA*!\n\nДля входу введіть вашу *електронну пошту*:",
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

bot.hears("📈 Аналітика", async (ctx) => {
  const session = await requireMethodist(ctx);
  if (!session) return;
  await ctx.reply(await renderAnalytics(session.user), { parse_mode: "Markdown" });
});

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

// Головний обробник тексту — керує кроками авторизації
bot.on("text", async (ctx) => {
  const session = getSession(ctx.chat.id);
  const text = (ctx.message.text || "").trim();

  // Пропускаємо команди/кнопки — вони обробляються вище
  if (text.startsWith("/")) return;

  try {
    // Активний багатокроковий флоу методиста (створення конкурсу/секції)
    if (session.step === "authorized" && session.flow) {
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
