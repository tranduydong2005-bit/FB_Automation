export type UserRole = 'admin' | 'sub_user';

export interface PagePermissionSummary {
  page_id: string;
  can_create_post: boolean;
  can_schedule_post: boolean;
  can_publish_now: boolean;
  can_view_insights: boolean;
}

export interface MyPagePermissions {
  can_create_post: boolean;
  can_schedule_post: boolean;
  can_publish_now: boolean;
  can_view_insights: boolean;
}

export interface UserProfile {
  id: string;
  email: string;
  full_name: string;
  role: UserRole;
  is_active?: boolean;
  last_login_at?: string | null;
  created_at?: string;
  page_permissions?: PagePermissionSummary[];
}

export interface AuthMeData {
  user: UserProfile;
  csrf_token: string;
  session: {
    id: string;
    expires_at: string;
    last_activity_at: string;
  };
}

export interface LoginData {
  user: UserProfile;
  csrf_token: string;
  expires_at: string;
}

export interface ChangePasswordData {
  password_changed: boolean;
  revoked_sessions_count: number;
  csrf_token: string;
  expires_at: string;
}

export interface SessionItem {
  id: string;
  created_at: string;
  last_activity_at: string;
  expires_at: string;
  ip: string | null;
  user_agent: string | null;
  is_current: boolean;
}

export type TokenStatus = 'valid' | 'expiring_soon' | 'reauth_required' | 'revoked';
export type PageStatus = 'active' | 'revoked' | 'paused' | 'reauth_required';

export interface ConnectedAccount {
  id: string;
  fb_user_id: string;
  fb_user_name: string;
  connected_by_user_id: string | null;
  login_mode: 'business' | 'standard';
  login_config_id: string | null;
  granted_scopes: string[];
  declined_scopes: string[];
  token_status: TokenStatus;
  token_expires_at: string | null;
  data_access_expires_at: string | null;
  reauth_reason: string | null;
  reauth_instructions: string | null;
  last_debugged_at: string | null;
  last_synced_at: string | null;
  created_at: string;
  updated_at: string;
  active_pages_count?: number;
  total_pages_count?: number;
}

export interface SyncSummary {
  upserted_count?: number;
  revoked_count?: number;
  missing_token_count?: number;
  checked_pages?: number;
  [key: string]: unknown;
}

export interface TimeWindow {
  start: string;
  end: string;
}

export interface FbPage {
  id: string;
  connected_account_id: string;
  fb_page_id: string;
  page_name: string;
  category: string | null;
  category_list: unknown[];
  tasks: string[];
  status: PageStatus;
  token_status: TokenStatus;
  reauth_reason: string | null;
  is_auto_post_enabled: boolean;
  pause_reason: string | null;
  paused_at: string | null;
  max_posts_per_day: number;
  min_interval_seconds: number;
  allowed_time_windows: TimeWindow[];
  template_variables: Record<string, string>;
  configured_insight_metrics: string[];
  buc_cooldown_until: string | null;
  last_buc_usage_json: Record<string, unknown> | null;
  webhook_subscribed: boolean;
  last_synced_at: string | null;
  last_token_checked_at: string | null;
  created_at: string;
  updated_at: string;
  my_permissions?: MyPagePermissions | null;
}

export interface QuotaToday {
  timezone: string;
  used: number;
  published_today: number;
  publishing_now: number;
  scheduled_on_fb_today: number;
  max_posts_per_day: number;
  remaining: number;
}

export interface PageGroupMemberSummary {
  id: string;
  fb_page_id: string;
  page_name: string;
  status: PageStatus;
  token_status: TokenStatus;
  is_auto_post_enabled: boolean;
}

export interface PageGroup {
  id: string;
  name: string;
  description: string | null;
  created_by: string | null;
  page_ids: string[];
  page_count: number;
  pages?: PageGroupMemberSummary[];
  created_at: string;
  updated_at: string;
}

export interface ApiSuccessEnvelope<T> {
  ok: true;
  dry_run: boolean;
  request_id: string;
  data: T;
}

export interface ApiErrorPayload {
  code: string;
  message: string;
  details?: unknown;
}

export interface ApiErrorEnvelope {
  ok: false;
  dry_run?: boolean;
  request_id?: string;
  error: ApiErrorPayload;
}
