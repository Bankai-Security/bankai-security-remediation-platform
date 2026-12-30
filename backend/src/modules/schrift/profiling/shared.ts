// What the Node.js and Python detectors have in common.
import type { Folder } from "./profile.js";
import { PLATFORM, SECRET } from "./source.js";
import { MAX_SETTINGS, type Inferred, type ProfiledApp } from "./types.js";

const VERSION = /^[\w.*^~<>=|, +-]{1,60}$/;

export const inferred = <T>(value: T, from: string): Inferred<T> => ({ value, from: from.slice(0, 300) });
export const version = (value: unknown, from: string): Inferred<string> | null =>
  typeof value === "string" && VERSION.test(value.trim()) ? inferred(value.trim(), from) : null;

export async function dockerfile(folder: Folder): Promise<{ image(name: string): Inferred<string> | null; port: Inferred<number> | null }> {
  const lines = (await folder.read("Dockerfile"))?.split(/\r?\n/).filter((line) => line.length < 1_000) ?? [];
  const exposed = Number(lines.map((line) => /^\s*EXPOSE\s+(\d{1,5})\b/i.exec(line)?.[1]).filter(Boolean).at(-1));
  return {
    image: (name) => {
      for (const line of lines) {
        const found = /^\s*FROM\s+(?:--platform=\S+\s+)?(\S+)/i.exec(line)?.[1]?.split("@")[0]?.split("/").at(-1);
        if (found?.startsWith(`${name}:`)) return version(found.slice(name.length + 1), "Dockerfile");
      }
      return null;
    },
    port: exposed >= 1 && exposed <= 65_535 ? inferred(exposed, "Dockerfile") : null,
  };
}

const SERVICES: Array<[string, RegExp, RegExp]> = [
  ["PostgreSQL", /^(pg|postgres|pg-promise|psycopg|psycopg2|psycopg2-binary|asyncpg)$/, /^(postgres|postgresql|postgis|pgvector)$/],
  ["MySQL", /^(mysql|mysql2|mariadb|mysqlclient|pymysql|aiomysql|mysql-connector-python)$/, /^(mysql|mariadb)$/],
  ["MongoDB", /^(mongodb|mongoose|pymongo|motor|mongoengine)$/, /^mongo$/],
  ["Redis", /^(redis|ioredis|bull|bullmq|aioredis|django-redis|rq)$/, /^(redis|valkey)$/],
  ["RabbitMQ", /^(amqplib|pika|aio-pika)$/, /^rabbitmq$/],
  ["Kafka", /^(kafkajs|kafka-python|confluent-kafka|aiokafka)$/, /^(kafka|cp-kafka)$/],
  ["Elasticsearch", /^(@elastic\/elasticsearch|elasticsearch)$/, /^elasticsearch$/],
];

/** Services named by a dependency or by a compose file beside the app. */
export async function services(folder: Folder, dependencies: Iterable<string>, manifest: string): Promise<ProfiledApp["services"]> {
  const found = new Map<string, string>();
  for (const dependency of dependencies) {
    for (const [name, pattern] of SERVICES) if (pattern.test(dependency) && !found.has(name)) found.set(name, `${manifest}: ${dependency}`);
  }
  for (const file of ["docker-compose.yml", "docker-compose.yaml", "compose.yml", "compose.yaml"]) {
    for (const line of (await folder.read(file))?.split(/\r?\n/) ?? []) {
      const image = line.length < 500 ? /^\s+image:\s*["']?([\w./-]+)/.exec(line)?.[1]?.split("/").at(-1) : undefined;
      if (!image) continue;
      for (const [name, , pattern] of SERVICES) if (pattern.test(image) && !found.has(name)) found.set(name, file);
    }
  }
  return [...found].map(([name, from]) => ({ name, from }));
}

/** Adds the names listed in an example settings file. Its values are never kept, and a real .env is never read. */
export async function settings(folder: Folder): Promise<ProfiledApp["settings"]> {
  const all = [...folder.source.settings];
  for (const file of [".env.example", ".env.sample", ".env.template"]) {
    for (const line of (await folder.read(file))?.split(/\r?\n/) ?? []) {
      const name = /^\s*(?:export\s+)?([A-Z][A-Z0-9_]{0,99})\s*=/.exec(line.slice(0, 200))?.[1];
      if (!name || PLATFORM.has(name) || all.some((item) => item.name === name)) continue;
      // Listed, but not seen in the code: whether it is needed is not known, so it counts as needed.
      all.push({ name, from: file, optional: false, secret: SECRET.test(name) });
    }
  }
  return all.sort((a, b) => a.name.localeCompare(b.name)).slice(0, MAX_SETTINGS);
}

export const missing = (app: Pick<ProfiledApp, "start" | "port" | "runtime">, locked: boolean): ProfiledApp["missing"] => [
  ...(app.start ? [] : ["start" as const]), ...(app.port ? [] : ["port" as const]),
  ...(locked ? [] : ["lockfile" as const]), ...(app.runtime ? [] : ["runtime" as const]),
];
