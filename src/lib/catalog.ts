import { promises as fs } from "fs";
import path from "path";
import { seedProducts, type Product } from "@/data/products";

const CATALOG_KEY = "shopverse:products";

type GlobalCatalog = {
  products?: Product[];
  redisSkipUntil?: number;
};

const REDIS_COOLDOWN_MS = 30_000;
const REDIS_TIMEOUT_MS = 2_500;

function globalStore(): GlobalCatalog {
  const g = globalThis as typeof globalThis & { __shopverseCatalog?: GlobalCatalog };
  if (!g.__shopverseCatalog) g.__shopverseCatalog = {};
  return g.__shopverseCatalog;
}

function runtimeCatalogPath() {
  // Local: persistent project file. On Vercel: /tmp (instance lifetime).
  if (process.env.VERCEL) {
    return path.join("/tmp", "shopverse-products.json");
  }
  return path.join(process.cwd(), "data", "products.json");
}

function bundledCatalogPath() {
  return path.join(process.cwd(), "data", "products.json");
}

/** Supports both Upstash native vars and Vercel Marketplace KV_* aliases. */
function redisCredentials() {
  const url =
    process.env.UPSTASH_REDIS_REST_URL || process.env.KV_REST_API_URL || "";
  const token =
    process.env.UPSTASH_REDIS_REST_TOKEN || process.env.KV_REST_API_TOKEN || "";
  if (!url || !token) return null;
  return { url, token };
}

function hasRedis() {
  return Boolean(redisCredentials());
}

function redisTemporarilyUnavailable() {
  return Date.now() < (globalStore().redisSkipUntil ?? 0);
}

function markRedisUnavailable() {
  globalStore().redisSkipUntil = Date.now() + REDIS_COOLDOWN_MS;
}

function markRedisAvailable() {
  globalStore().redisSkipUntil = 0;
}

async function getRedis() {
  const creds = redisCredentials();
  if (!creds) throw new Error("Redis credentials are not configured");
  const { Redis } = await import("@upstash/redis");
  return new Redis({
    ...creds,
    retry: false,
    signal: () => AbortSignal.timeout(REDIS_TIMEOUT_MS),
  });
}

function logCatalogError(message: string, error: unknown) {
  console.error(message, error);
}

export function persistenceMode(): "redis" | "file" | "memory" {
  if (hasRedis()) return "redis";
  if (!process.env.VERCEL) return "file";
  return "memory";
}

/** Returns the stored catalog, or null only if the store was never written. An empty array is valid (admin deleted everything). */
async function readCatalogFile(target: string): Promise<Product[] | null> {
  try {
    const raw = await fs.readFile(target, "utf8");
    const parsed = JSON.parse(raw) as Product[];
    if (Array.isArray(parsed)) return parsed;
  } catch {
    // file missing / unreadable — never initialized
  }
  return null;
}

async function writeFileCatalog(products: Product[]) {
  const target = runtimeCatalogPath();
  await fs.mkdir(path.dirname(target), { recursive: true });
  await fs.writeFile(target, JSON.stringify(products, null, 2), "utf8");
}

async function readRedisCatalog(): Promise<Product[] | null> {
  const redis = await getRedis();
  const data = await redis.get<Product[]>(CATALOG_KEY);
  // null = key never written; an empty array is a valid, intentionally empty catalog
  return Array.isArray(data) ? data : null;
}

async function writeRedisCatalog(products: Product[]) {
  const redis = await getRedis();
  await redis.set(CATALOG_KEY, products);
}

async function loadCatalog(): Promise<Product[]> {
  const store = globalStore();

  if (hasRedis() && !redisTemporarilyUnavailable()) {
    try {
      const fromRedis = await readRedisCatalog();
      markRedisAvailable();
      if (fromRedis !== null) {
        store.products = fromRedis;
        return structuredClone(fromRedis);
      }
    } catch (error) {
      markRedisUnavailable();
      logCatalogError(
        "SHOPVERSE Redis read failed; falling back to the local catalog",
        error,
      );
    }
  }

  if (store.products !== undefined) {
    return structuredClone(store.products);
  }

  const fromRuntimeFile = await readCatalogFile(runtimeCatalogPath());
  if (fromRuntimeFile !== null) {
    store.products = fromRuntimeFile;
    return structuredClone(fromRuntimeFile);
  }

  if (process.env.VERCEL) {
    const fromRepo = await readCatalogFile(bundledCatalogPath());
    if (fromRepo !== null) {
      store.products = fromRepo;
      return structuredClone(fromRepo);
    }
  }

  // First run ever: seed the sample catalog once.
  store.products = structuredClone(seedProducts);
  if (!process.env.VERCEL || hasRedis()) {
    try {
      await saveCatalog(store.products);
    } catch (error) {
      logCatalogError("SHOPVERSE catalog seed save failed", error);
    }
  }
  return structuredClone(store.products);
}

export async function getCatalog(): Promise<Product[]> {
  try {
    return await loadCatalog();
  } catch (error) {
    logCatalogError("SHOPVERSE catalog load failed; using seed products", error);
    return structuredClone(seedProducts);
  }
}

export async function saveCatalog(products: Product[]): Promise<{ mode: string }> {
  const store = globalStore();
  store.products = structuredClone(products);

  if (hasRedis() && !redisTemporarilyUnavailable()) {
    try {
      await writeRedisCatalog(products);
      markRedisAvailable();
      return { mode: "redis" };
    } catch (error) {
      markRedisUnavailable();
      logCatalogError(
        "SHOPVERSE Redis write failed; saving to the local catalog instead",
        error,
      );
    }
  }

  try {
    await writeFileCatalog(products);
    return { mode: process.env.VERCEL ? "memory+tmp" : "file" };
  } catch {
    return { mode: "memory" };
  }
}

export function slugify(name: string): string {
  return name
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

export type ProductInput = {
  name: string;
  price: number;
  category: Product["category"];
  description: string;
  details?: string[] | string;
  colors?: string[] | string;
  image: string;
  gallery?: string[] | string;
  featured?: boolean;
  badge?: string;
  rating?: number;
  reviews?: number;
  slug?: string;
};

function toList(value: string[] | string | undefined): string[] {
  if (!value) return [];
  if (Array.isArray(value)) return value.map((v) => v.trim()).filter(Boolean);
  return value
    .split(/\n|,/)
    .map((v) => v.trim())
    .filter(Boolean);
}

export function normalizeProduct(
  input: ProductInput,
  existing?: Product,
): Product {
  const name = input.name.trim();
  const slug = (input.slug?.trim() || slugify(name) || `item-${Date.now()}`).toLowerCase();
  const image = input.image.trim();
  const gallery = toList(input.gallery);
  if (image && !gallery.includes(image)) gallery.unshift(image);

  return {
    id: existing?.id || `${Date.now()}`,
    slug,
    name,
    price: Number(input.price),
    category: input.category,
    rating: input.rating ?? existing?.rating ?? 5,
    reviews: input.reviews ?? existing?.reviews ?? 0,
    description: input.description.trim(),
    details: toList(input.details),
    colors: toList(input.colors),
    image,
    gallery: gallery.length ? gallery : [image],
    featured: Boolean(input.featured),
    badge: input.badge?.trim() || undefined,
  };
}
