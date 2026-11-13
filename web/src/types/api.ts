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

// ===== Đợt 2: Media, Posts, Post Targets, Bulk Posts, Recurring Schedules =====

export type MediaType = 'image' | 'video';
export type MediaSourceType = 'upload' | 'remote_url';
export type MediaStatus = 'ready' | 'deleted';

export interface MediaAsset {
  id: string;
  uploaded_by: string;
  source_type: MediaSourceType;
  media_type: MediaType;
  original_filename: string | null;
  mime_type: string;
  file_size_bytes: number | null;
  storage_path: string | null;
  remote_url: string | null;
  sha256_checksum: string;
  status: MediaStatus;
  created_at: string;
}

export type PostType = 'text' | 'link' | 'photo' | 'multi_photo' | 'video';
export type PostStatus =
  | 'draft'
  | 'scheduled'
  | 'processing'
  | 'completed'
  | 'partial_failed'
  | 'failed'
  | 'cancelled';

export type PostTargetStatus =
  | 'draft'
  | 'scheduled'
  | 'scheduled_on_fb'
  | 'publishing'
  | 'published'
  | 'failed_retryable'
  | 'failed'
  | 'cancelled';

export type ScheduleMode = 'immediate' | 'internal' | 'fb_native';

export interface PostTargetDto {
  id: string;
  post_id: string;
  page_id: string;
  fb_page_id: string | null;
  page_name: string | null;
  variant_message: string | null;
  rendered_message: string | null;
  content_hash: string;
  schedule_mode: ScheduleMode | null;
  scheduled_for: string | null;
  fb_scheduled_publish_time: number | null;
  status: PostTargetStatus;
  queue_job_id: string | null;
  fb_post_id: string | null;
  fb_permalink_url: string | null;
  fb_unpublished_media_ids: unknown[] | null;
  is_dry_run: boolean;
  dry_run_payload: Record<string, unknown> | null;
  attempt_count: number;
  max_attempts: number;
  publishing_started_at: string | null;
  publishing_heartbeat_at: string | null;
  publishing_lease_expires_at: string | null;
  published_at: string | null;
  next_retry_at: string | null;
  needs_reconcile: boolean;
  reconciled_at: string | null;
  reconcile_status: string | null;
  reconcile_note: string | null;
  last_error_code: number | null;
  last_error_subcode: number | null;
  last_error_category: string | null;
  last_error_message: string | null;
  last_fbtrace_id: string | null;
  created_at: string;
  updated_at: string;
}

export interface PostTargetSummary {
  total: number;
  draft: number;
  scheduled: number;
  publishing: number;
  published: number;
  failed_retryable: number;
  failed: number;
  cancelled: number;
}

export interface PostDto {
  id: string;
  author_id: string;
  recurring_schedule_id: string | null;
  title: string | null;
  post_type: PostType;
  base_message: string;
  link_url: string | null;
  media_asset_ids: string[];
  status: PostStatus;
  schedule_mode: ScheduleMode | null;
  scheduled_at: string | null;
  timezone: string;
  stagger_delay_sec: number;
  jitter_max_sec: number;
  dedup_window_hours: number;
  target_summary: PostTargetSummary;
  targets: PostTargetDto[];
  created_at: string;
  updated_at: string;
}

export type RecurringFrequency = 'daily' | 'weekly';

export interface RecurringScheduleDto {
  id: string;
  created_by: string;
  title: string;
  post_type: PostType;
  base_message: string;
  link_url: string | null;
  media_asset_ids: string[];
  frequency: RecurringFrequency;
  days_of_week: number[];
  time_of_day: string;
  timezone: string;
  stagger_delay_sec: number;
  jitter_max_sec: number;
  target_page_ids: string[];
  target_group_ids: string[];
  page_variants: Record<string, string>;
  is_dry_run: boolean;
  is_active: boolean;
  start_date: string;
  end_date: string | null;
  last_run_at: string | null;
  next_run_at: string | null;
  created_at: string;
  updated_at: string;
}

// ===== Đợt 3: Insights, Alerts, Users/Page Permissions, Audit Logs =====

export interface InsightSnapshotDto {
  id: string;
  post_target_id: string;
  page_id: string;
  fb_post_id: string;
  fetched_at: string;
  reactions_count: number;
  comments_count: number;
  shares_count: number;
  reach_count: number | null;
  reach_metric_name: string | null;
  raw_insights_payload: Record<string, unknown>;
  deprecated_metrics: string[];
  is_dry_run: boolean;
}

export interface PageInsightsSummaryData {
  page: {
    id: string;
    fb_page_id: string;
    page_name: string;
    configured_insight_metrics: string[];
  };
  include_dry_run: boolean;
  summary: {
    total_snapshots: number;
    total_posts_tracked: number;
    total_reactions: number;
    total_comments: number;
    total_shares: number;
    total_reach: number;
    latest_fetched_at: string | null;
    deprecated_metrics: string[];
  };
  items: InsightSnapshotDto[];
}

export interface PostTargetInsightsData {
  target: {
    id: string;
    post_id: string;
    page_id: string;
    page_name: string;
    fb_page_id: string;
    fb_post_id: string | null;
    status: PostTargetStatus;
    is_dry_run: boolean;
  };
  items: InsightSnapshotDto[];
  next_cursor: string | null;
  has_more: boolean;
}

export type AlertSeverity = 'info' | 'warning' | 'critical';
export type AlertType =
  | 'REAUTH_REQUIRED'
  | 'PAGE_PAUSED_368'
  | 'PAGE_REVOKED'
  | 'RATE_LIMIT_BUC_80001'
  | 'STUCK_POST_UNCONFIRMED'
  | 'INSIGHT_METRIC_DEPRECATED';

export interface SystemAlertDto {
  id: string;
  alert_type: AlertType;
  severity: AlertSeverity;
  connected_account_id: string | null;
  page_id: string | null;
  page_name: string | null;
  post_target_id: string | null;
  title: string;
  message: string;
  action_instructions: string | null;
  is_resolved: boolean;
  resolved_at: string | null;
  resolved_by: string | null;
  created_at: string;
}

export interface ManagedUserDto {
  id: string;
  email: string;
  full_name: string;
  role: UserRole;
  is_active: boolean;
  failed_login_attempts: number;
  last_failed_login_at: string | null;
  locked_until: string | null;
  last_login_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface UserPagePermissionItem {
  page_id: string;
  fb_page_id: string;
  page_name: string;
  page_status: PageStatus;
  can_create_post: boolean;
  can_schedule_post: boolean;
  can_publish_now: boolean;
  can_view_insights: boolean;
  granted_by?: string | null;
  updated_at?: string;
}

export interface AuditLogDto {
  id: string;
  user_id: string | null;
  page_id: string | null;
  action: string;
  entity_type: string;
  entity_id: string | null;
  ip_address: string | null;
  user_agent: string | null;
  metadata: Record<string, unknown>;
  created_at: string;
}

export interface FacebookPagePostDto {
  id: string;
  message: string | null;
  created_time: string | null;
  permalink_url: string | null;
  full_picture: string | null;
  media_type: string;
  media_preview_url: string | null;
  media_source_url: string | null;
  likes_count: number;
  comments_count: number;
  shares_count: number;
  views_count: number | null;
}

export interface PageFacebookPostsData {
  items: FacebookPagePostDto[];
  pagination: {
    limit: number;
    has_more: boolean;
    next_cursor: string | null;
  };
  simulated_dry_run: boolean;
}
