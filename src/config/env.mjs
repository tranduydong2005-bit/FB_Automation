/**
 * Cấu hình trung tâm & Fail-Fast Env Validator bằng Zod
 * - Không bao giờ dùng Boolean(str) hay z.coerce.boolean() cho chuỗi biến môi trường.
 * - DRY_RUN chỉ nhận đúng 'true' hoặc 'false' (mặc định 'true').
 * - Ở NODE_ENV=production bắt buộc COOKIE_SECURE=true (fail-fast nếu đặt false).
 * - Không in hoặc log giá trị nhạy cảm khi báo lỗi cấu hình.
 */

import { z } from 'zod';

const StrictBooleanStringSchema = z
  .enum(['true', 'false'])
  .transform((val) => val === 'true');

const EncryptionKeysSchema = z
  .string()
  .min(2)
  .transform((raw, ctx) => {
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'ENCRYPTION_KEYS_JSON phải là chuỗi JSON hợp lệ',
      });
      return z.NEVER;
    }

    const innerSchema = z
      .object({
        currentKeyId: z.string().trim().min(1).max(64),
        keys: z.record(
          z.string().trim().min(1).max(64),
          z
            .string()
            .trim()
            .regex(/^[0-9a-fA-F]{64}$/, 'Mỗi khóa AES-256 phải gồm đúng 64 ký tự hex (32 bytes)')
        ),
      })
      .strict();

    const checked = innerSchema.safeParse(parsed);
    if (!checked.success) {
      for (const issue of checked.error.issues) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: issue.path,
          message: issue.message,
        });
      }
      return z.NEVER;
    }

    if (!checked.data.keys[checked.data.currentKeyId]) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['currentKeyId'],
        message: 'currentKeyId phải tồn tại trong danh sách keys của ENCRYPTION_KEYS_JSON',
      });
      return z.NEVER;
    }

    return checked.data;
  });

const CorsAllowedOriginsSchema = z
  .string()
  .min(1, 'CORS_ALLOWED_ORIGINS không được rỗng')
  .transform((raw, ctx) => {
    const items = raw
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);

    if (items.length === 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'CORS_ALLOWED_ORIGINS phải có ít nhất 1 origin hợp lệ',
      });
      return z.NEVER;
    }

    const normalized = [];
    for (const item of items) {
      try {
        const u = new URL(item);
        if (u.protocol !== 'http:' && u.protocol !== 'https:') {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: `Origin không hợp lệ trong CORS_ALLOWED_ORIGINS (chỉ nhận http/https): ${u.origin}`,
          });
          return z.NEVER;
        }
        if (u.pathname !== '/' || u.search || u.hash) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: `Origin trong CORS_ALLOWED_ORIGINS không được chứa path/query/hash: ${item}`,
          });
          return z.NEVER;
        }
        normalized.push(u.origin);
      } catch {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `Origin không đúng định dạng URL trong CORS_ALLOWED_ORIGINS: ${item}`,
        });
        return z.NEVER;
      }
    }

    return Array.from(new Set(normalized));
  });

export const EnvConfigSchema = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    PORT: z.coerce.number().int().min(0).max(65535).default(3000),
    HOST: z.string().trim().min(1).default('127.0.0.1'),
    TRUST_PROXY: StrictBooleanStringSchema.default(false),

    // DRY_RUN chỉ nhận 'true' hoặc 'false', mặc định 'true' (boolean true sau transform)
    DRY_RUN: StrictBooleanStringSchema.default(true),

    DATABASE_URL: z
      .string()
      .trim()
      .min(1, 'DATABASE_URL là bắt buộc')
      .refine((val) => /^postgres(?:ql)?:\/\/.+/i.test(val), {
        message: 'DATABASE_URL phải bắt đầu bằng postgres:// hoặc postgresql://',
      }),

    DB_POOL_MAX_API: z.coerce.number().int().min(1).max(100).default(10),
    DB_POOL_MAX_WORKER: z.coerce.number().int().min(1).max(100).default(10),

    COOKIE_SECURE: StrictBooleanStringSchema,
    CORS_ALLOWED_ORIGINS: CorsAllowedOriginsSchema,
    CSRF_SERVER_SECRET: z
      .string()
      .min(32, 'CSRF_SERVER_SECRET phải dài tối thiểu 32 ký tự'),

    SESSION_ABSOLUTE_TTL_SEC: z.coerce.number().int().min(300).max(2592000).default(86400),
    SESSION_IDLE_TTL_SEC: z.coerce.number().int().min(60).max(604800).default(7200),
    API_IP_RATE_LIMIT_MAX: z.coerce.number().int().min(1).max(10000).default(300),

    ENCRYPTION_KEYS_JSON: EncryptionKeysSchema,

    // Phiên bản Graph API cần đối chiếu tài liệu Meta
    GRAPH_API_VERSION: z
      .string()
      .trim()
      .regex(/^v\d+\.\d+$/, 'GRAPH_API_VERSION phải có dạng vXX.X (ví dụ v22.0)'),
    FB_APP_ID: z.string().trim().min(1, 'FB_APP_ID là bắt buộc'),
    FB_APP_SECRET: z.string().trim().min(8, 'FB_APP_SECRET là bắt buộc'),
    FB_LOGIN_MODE: z.enum(['business', 'standard']).default('business'),
    FB_LOGIN_CONFIG_ID: z.string().trim().optional(),
    FB_OAUTH_REDIRECT_URI: z
      .string()
      .trim()
      .url()
      .optional(),
    WEBHOOK_VERIFY_TOKEN: z
      .string()
      .trim()
      .min(8, 'WEBHOOK_VERIFY_TOKEN tối thiểu 8 ký tự'),
    PUBLIC_BASE_URL: z
      .string()
      .trim()
      .url('PUBLIC_BASE_URL phải là URL hợp lệ')
      .refine((u) => {
        try {
          const parsed = new URL(u);
          return (
            (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
            !parsed.search &&
            !parsed.hash
          );
        } catch {
          return false;
        }
      }, 'PUBLIC_BASE_URL chỉ nhận http:// hoặc https:// và không chứa query/hash')
      .transform((u) => u.replace(/\/+$/, ''))
      .optional(),

    MEDIA_STORAGE_DIR: z
      .string()
      .trim()
      .min(1)
      .default('./storage/media')
      .refine(
        (dir) => !/(?:^|[\\/])public(?:[\\/]|$)/i.test(dir),
        'MEDIA_STORAGE_DIR bắt buộc nằm ngoài thư mục public'
      ),
    MAX_IMAGE_SIZE_BYTES: z.coerce
      .number()
      .int()
      .min(1024)
      .max(52428800)
      .default(10485760),
    MAX_VIDEO_SIZE_BYTES: z.coerce
      .number()
      .int()
      .min(1024)
      .max(1073741824)
      .default(209715200),
    MAX_CONCURRENT_UPLOADS: z.coerce.number().int().min(1).max(32).default(4),
    MAX_BULK_TARGET_PAGES: z.coerce.number().int().min(1).max(50).default(50),
  })
  .superRefine((cfg, ctx) => {
    // 1. Ở NODE_ENV=production bắt buộc COOKIE_SECURE=true
    if (cfg.NODE_ENV === 'production' && cfg.COOKIE_SECURE !== true) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['COOKIE_SECURE'],
        message: 'Khi NODE_ENV=production, bắt buộc COOKIE_SECURE=true',
      });
    }

    // 2. Khi dùng Facebook Login for Business (FB_LOGIN_MODE=business), bắt buộc có FB_LOGIN_CONFIG_ID
    if (
      cfg.FB_LOGIN_MODE === 'business' &&
      (!cfg.FB_LOGIN_CONFIG_ID || cfg.FB_LOGIN_CONFIG_ID.trim() === '')
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['FB_LOGIN_CONFIG_ID'],
        message: 'FB_LOGIN_CONFIG_ID là bắt buộc khi FB_LOGIN_MODE=business',
      });
    }
  });

/**
 * Parse và xác thực biến môi trường theo cơ chế Fail-Fast.
 * Chỉ báo tên trường và thông điệp lỗi, tuyệt đối không in giá trị nhạy cảm.
 */
export function loadEnvConfig(rawEnv = process.env) {
  const result = EnvConfigSchema.safeParse(rawEnv);
  if (!result.success) {
    const safeIssues = result.error.issues.map((issue) => ({
      field: issue.path.join('.') || 'root',
      message: issue.message,
    }));
    const summary = safeIssues.map((i) => `${i.field}: ${i.message}`).join('; ');
    const err = new Error(`Cấu hình môi trường không hợp lệ (Fail-Fast): ${summary}`);
    err.code = 'INVALID_ENV_CONFIG';
    err.issues = safeIssues;
    throw err;
  }

  return Object.freeze({
    ...result.data,
    SESSION_COOKIE_NAME: result.data.COOKIE_SECURE ? '__Host-fb_session' : 'fb_session',
  });
}
