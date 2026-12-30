// The empty databases and queues that can run beside an app, and the settings that point the app at them.

const USER = "bankai";
const PASSWORD = "bankai-test-only";
const DATABASE = "app";

interface Service { image: string; host: string; port: number; env: Record<string, string>; command: string; prefixes: string[]; url: string }

/** By the names a profile uses. The credentials are public: each database is empty and lives for one run. */
const SERVICES: Record<string, Service> = {
  PostgreSQL: {
    image: "postgres:16-alpine", host: "postgres", port: 5432, env: { POSTGRES_USER: USER, POSTGRES_PASSWORD: PASSWORD, POSTGRES_DB: DATABASE }, command: "",
    prefixes: ["DATABASE", "DB", "SQL", "POSTGRESQL", "POSTGRES", "PG"], url: `postgresql://${USER}:${PASSWORD}@postgres:5432/${DATABASE}`,
  },
  MySQL: {
    // Older drivers know only the older way to sign in.
    image: "mysql:8.0", host: "mysql", port: 3306, env: { MYSQL_USER: USER, MYSQL_PASSWORD: PASSWORD, MYSQL_DATABASE: DATABASE, MYSQL_ROOT_PASSWORD: PASSWORD }, command: "--default-authentication-plugin=mysql_native_password",
    prefixes: ["DATABASE", "DB", "SQL", "MYSQL", "MARIADB"], url: `mysql://${USER}:${PASSWORD}@mysql:3306/${DATABASE}`,
  },
  MongoDB: { image: "mongo:7", host: "mongo", port: 27017, env: {}, command: "", prefixes: ["MONGODB", "MONGO"], url: `mongodb://mongo:27017/${DATABASE}` },
  Redis: { image: "redis:7-alpine", host: "redis", port: 6379, env: {}, command: "", prefixes: ["REDIS"], url: "redis://redis:6379" },
  RabbitMQ: {
    image: "rabbitmq:3-alpine", host: "rabbitmq", port: 5672, env: { RABBITMQ_DEFAULT_USER: USER, RABBITMQ_DEFAULT_PASS: PASSWORD }, command: "",
    prefixes: ["RABBITMQ", "RABBIT", "AMQP"], url: `amqp://${USER}:${PASSWORD}@rabbitmq:5672`,
  },
};

export const service = (name: string): Service | undefined => (Object.hasOwn(SERVICES, name) ? SERVICES[name] : undefined);

/** Values for the address settings the code reads, such as DATABASE_URL or REDIS_HOST. Two databases never claim the same name: the first one does. */
export function connectionSettings(reads: string[], names: string[]): Record<string, string> {
  const found: Record<string, string> = {};
  for (const name of names) {
    const item = service(name);
    if (!item) continue;
    const setting = new RegExp(`^(?:${item.prefixes.join("|")})_?(?:(URL|URI|DSN|CONNECTION_STRING)|(HOST|HOSTNAME|SERVER)|(PORT)|(USER|USERNAME)|(PASS|PASSWORD|PWD)|(NAME|DATABASE|DB))$`, "i");
    for (const read of reads) {
      const match = setting.exec(read);
      if (!match || read in found) continue;
      const signsIn = item.url.includes("@");
      const value = match[1] ? item.url : match[2] ? item.host : match[3] ? String(item.port) : match[4] ? (signsIn ? USER : null) : match[5] ? (signsIn ? PASSWORD : null) : item.url.endsWith(`/${DATABASE}`) ? DATABASE : null;
      if (value !== null) found[read] = value;
    }
  }
  return found;
}
