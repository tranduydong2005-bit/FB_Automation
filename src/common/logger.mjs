/**
 * Bộ che thông tin nhạy cảm (Redacting Logger)
 * - Tự động che toàn bộ: access_token, client_secret, fb_exchange_token, authorization,
 *   appsecret_proof, mật khẩu (password/current_password/new_password/password_hash),
 *   cookie/set-cookie, csrf_token, DATABASE_URL, ENCRYPTION_KEYS_JSON, FB_APP_SECRET,
 *   WEBHOOK_VERIFY_TOKEN, CSRF_SERVER_SECRET, và các chuỗi token dạng EAA... hoặc URI kết nối DB.
 * - Hỗ trợ che đệ quy trên Object, Array, Error, chuỗi URL query và chuỗi văn bản bất kỳ.
 */

const SENSITIVE_KEY_EXACT = new Set([
  'access_token',
  'page_access_token',
  'user_access_token',
  'input_token',
  'client_secret',
  'fb_exchange_token',
  'authorization',
  'appsecret_proof',
  'password',
  'current_password',
  'new_password',
  'password_hash',
  'passwd',
  'pwd',
  'secret',
  'token',
  'token_hash',
  'csrf_token',
  'x-csrf-token',
  'x-hub-signature-256',
  'cookie',
  'set-cookie',
  'database_url',
  'pgpassword',
  'encryption_keys_json',
  'csrf_server_secret',
  'fb_app_secret',
  'webhook_verify_token',
  'encrypted_user_token',
  'encrypted_page_token',
]);

const SENSITIVE_KEY_PATTERN =
  /(access_token|client_secret|fb_exchange_token|authorization|appsecret_proof|password|passwd|pwd|secret|token|cookie|database_url|encryption_key)/i;

const QUERY_PARAM_SECRET_REGEX =
  /([?&](?:access_token|input_token|client_secret|fb_exchange_token|appsecret_proof|password|passwd|pwd|secret|token|code|hub\.verify_token)=)([^&#\s"']+)/gi;

const KEY_VALUE_SECRET_REGEX =
  /\b(access_token|input_token|client_secret|fb_exchange_token|authorization|appsecret_proof|password|current_password|new_password|passwd|pwd|secret|database_url)\s*([=:])\s*([^\s,&'";]+)/gi;

const BEARER_TOKEN_REGEX = /\b(Bearer)\s+([A-Za-z0-9._~+/=-]{8,})/gi;
const POSTGRES_URI_REGEX = /\bpostgres(?:ql)?:\/\/[^\s'"]+/gi;
const META_EAA_TOKEN_REGEX = /\bEAA[A-Za-z0-9]{16,}\b/g;

export const REDACTED_PLACEHOLDER = '[REDACTED]';

/**
 * Che mọi chuỗi kết nối DB, query param nhạy cảm, Bearer token và Meta EAA token trong chuỗi.
 */
export function redactString(input, runtimeSecrets = []) {
  if (typeof input !== 'string' || input.length === 0) {
    return input;
  }

  let output = input;

  // Che các biến môi trường bí mật nếu chẳng may xuất hiện nguyên văn
  const envSecrets = [
    process.env.DATABASE_URL,
    process.env.PGPASSWORD,
    process.env.FB_APP_SECRET,
    process.env.CSRF_SERVER_SECRET,
    process.env.WEBHOOK_VERIFY_TOKEN,
    process.env.ENCRYPTION_KEYS_JSON,
    ...runtimeSecrets,
  ].filter((v) => typeof v === 'string' && v.trim().length >= 6);

  for (const secretVal of envSecrets) {
    if (output.includes(secretVal)) {
      output = output.split(secretVal).join(REDACTED_PLACEHOLDER);
    }
  }

  // Che URI kết nối PostgreSQL
  output = output.replace(POSTGRES_URI_REGEX, 'postgresql://[REDACTED]');

  // Che query string chứa access_token, client_secret, fb_exchange_token, appsecret_proof, password...
  output = output.replace(QUERY_PARAM_SECRET_REGEX, `$1${REDACTED_PLACEHOLDER}`);

  // Che Bearer token
  output = output.replace(BEARER_TOKEN_REGEX, `$1 ${REDACTED_PLACEHOLDER}`);

  // Che cặp key=value hoặc key: value trong chuỗi tự do
  output = output.replace(KEY_VALUE_SECRET_REGEX, `$1$2${REDACTED_PLACEHOLDER}`);

  // Che token Facebook dạng EAA...
  output = output.replace(META_EAA_TOKEN_REGEX, REDACTED_PLACEHOLDER);

  return output;
}

export function isSensitiveKey(key) {
  if (typeof key !== 'string') {
    return false;
  }
  const normalized = key.trim().toLowerCase();
  return SENSITIVE_KEY_EXACT.has(normalized) || SENSITIVE_KEY_PATTERN.test(normalized);
}

/**
 * Sao chép và che đệ quy toàn bộ trường nhạy cảm trong Object/Array/Error (chống vòng lặp tham chiếu).
 */
export function redactSensitiveData(value, seen = new WeakSet()) {
  if (value === null || value === undefined) {
    return value;
  }

  if (typeof value === 'string') {
    return redactString(value);
  }

  if (typeof value !== 'object') {
    return value;
  }

  if (value instanceof Date) {
    return value.toISOString();
  }

  if (Buffer.isBuffer(value)) {
    return `[Buffer ${value.length}B]`;
  }

  if (seen.has(value)) {
    return '[Circular]';
  }
  seen.add(value);

  if (Array.isArray(value)) {
    return value.map((item) => redactSensitiveData(item, seen));
  }

  if (value instanceof Error) {
    const errObj = {
      name: value.name,
      message: redactString(value.message),
    };
    if (value.code !== undefined) {
      errObj.code = value.code;
    }
    if (value.statusCode !== undefined) {
      errObj.statusCode = value.statusCode;
    }
    if (value.stack) {
      errObj.stack = redactString(value.stack);
    }
    for (const [k, v] of Object.entries(value)) {
      if (!(k in errObj)) {
        errObj[k] = isSensitiveKey(k) ? REDACTED_PLACEHOLDER : redactSensitiveData(v, seen);
      }
    }
    return errObj;
  }

  const sanitized = {};
  for (const [k, v] of Object.entries(value)) {
    if (isSensitiveKey(k)) {
      sanitized[k] = REDACTED_PLACEHOLDER;
    } else {
      sanitized[k] = redactSensitiveData(v, seen);
    }
  }
  return sanitized;
}

/**
 * Tạo structured JSON logger đã tích hợp bộ lọc che thông tin nhạy cảm.
 */
export function createLogger(options = {}) {
  const sink = options.sink || ((line) => process.stdout.write(`${line}\n`));
  const defaultMeta = options.defaultMeta || {};

  function write(level, message, meta = {}) {
    const entry = {
      timestamp: new Date().toISOString(),
      level,
      message: redactString(String(message || '')),
      ...redactSensitiveData({ ...defaultMeta, ...meta }),
    };
    const serialized = JSON.stringify(entry);
    sink(serialized, entry);
    return entry;
  }

  return {
    debug: (message, meta) => write('debug', message, meta),
    info: (message, meta) => write('info', message, meta),
    warn: (message, meta) => write('warn', message, meta),
    error: (message, meta) => write('error', message, meta),
  };
}

export const logger = createLogger();
