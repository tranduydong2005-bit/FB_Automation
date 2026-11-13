import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  decryptToken,
  encryptToken,
} from '../../src/common/crypto.mjs';
import { loadEnvConfig } from '../../src/config/env.mjs';
import {
  buildFacebookOAuthDialogUrl,
  computeAppSecretProof,
  createGraphClient,
  GraphApiError,
} from '../../src/infra/graph-client.mjs';

function makeUnitConfig(overrides = {}) {
  return loadEnvConfig({
    NODE_ENV: 'test',
    PORT: '3000',
    HOST: '127.0.0.1',
    TRUST_PROXY: 'false',
    DRY_RUN: 'true',
    DATABASE_URL: 'postgresql://127.0.0.1:5432/fb_automation_test',
    COOKIE_SECURE: 'false',
    CORS_ALLOWED_ORIGINS: 'http://localhost:3000',
    CSRF_SERVER_SECRET: '0123456789abcdef0123456789abcdef0123456789abcdef',
    ENCRYPTION_KEYS_JSON: JSON.stringify({
      currentKeyId: 'k1',
      keys: {
        k1: '11'.repeat(32),
        k2: '22'.repeat(32),
      },
    }),
    GRAPH_API_VERSION: 'v22.0',
    FB_APP_ID: 'app_999',
    FB_APP_SECRET: 'super_secret_app_value_123',
    FB_LOGIN_MODE: 'business',
    FB_LOGIN_CONFIG_ID: 'cfg_business_888',
    FB_OAUTH_REDIRECT_URI: 'http://localhost:3000/api/v1/oauth/facebook/callback',
    WEBHOOK_VERIFY_TOKEN: 'verify_token_123456',
    ...overrides,
  });
}

describe('Unit Test: AES-256-GCM Key Rotation & Safe Graph API Client', () => {
  it('1. encryptToken/decryptToken dùng AES-256-GCM (12B IV, 16B AuthTag) và hỗ trợ xoay khóa k1 -> k2', () => {
    const keysV1 = {
      currentKeyId: 'k1',
      keys: {
        k1: 'aa'.repeat(32),
      },
    };
    const rawUserToken = 'EAAB_test_secret_user_token_value_123456';
    const enc1 = encryptToken(rawUserToken, keysV1);

    assert.equal(enc1.keyId, 'k1');
    assert.equal(Buffer.from(enc1.iv, 'base64').length, 12);
    assert.equal(Buffer.from(enc1.authTag, 'base64').length, 16);
    assert.notEqual(enc1.ciphertext, rawUserToken);

    // Xoay khóa sang k2 (vẫn giữ k1 để giải mã token cũ)
    const keysV2 = {
      currentKeyId: 'k2',
      keys: {
        k1: 'aa'.repeat(32),
        k2: 'bb'.repeat(32),
      },
    };
    assert.equal(decryptToken(enc1, keysV2), rawUserToken);

    const enc2 = encryptToken(rawUserToken, keysV2);
    assert.equal(enc2.keyId, 'k2');
    assert.equal(decryptToken(enc2, keysV2), rawUserToken);

    // Chỉnh sửa 1 byte authTag hoặc ciphertext phải báo lỗi giải mã GCM
    const tamperedTag = Buffer.from(enc2.authTag, 'base64');
    tamperedTag[0] ^= 0xff;
    assert.throws(() =>
      decryptToken({ ...enc2, authTag: tamperedTag.toString('base64') }, keysV2)
    );
  });

  it('2. buildFacebookOAuthDialogUrl tạo URL đúng theo FB_LOGIN_MODE=business vs standard', () => {
    const bizConfig = makeUnitConfig();
    const bizUrl = new URL(
      buildFacebookOAuthDialogUrl({
        config: bizConfig,
        state: 'state_abc_123',
        redirectUri: 'http://localhost:3000/api/v1/oauth/facebook/callback',
      })
    );
    assert.equal(bizUrl.pathname, '/v22.0/dialog/oauth');
    assert.equal(bizUrl.searchParams.get('config_id'), 'cfg_business_888');
    assert.equal(bizUrl.searchParams.get('state'), 'state_abc_123');
    assert.equal(bizUrl.searchParams.get('scope'), null);

    const stdConfig = makeUnitConfig({ FB_LOGIN_MODE: 'standard' });
    const stdUrl = new URL(
      buildFacebookOAuthDialogUrl({
        config: stdConfig,
        state: 'state_std_456',
        redirectUri: 'http://localhost:3000/api/v1/oauth/facebook/callback',
      })
    );
    assert.equal(stdUrl.searchParams.get('config_id'), null);
    assert.ok(stdUrl.searchParams.get('scope')?.includes('pages_manage_posts'));
  });

  it('3. GraphClient gửi token qua Bearer + appsecret_proof, POST form-urlencoded cho oauth/access_token, và phân trang /me/accounts', async () => {
    const config = makeUnitConfig();
    const calls = [];
    const userToken = 'EAAG_user_long_lived_mock_token';
    const expectedProof = computeAppSecretProof(userToken, config.FB_APP_SECRET);

    const mockFetch = async (url, init) => {
      calls.push({ url: String(url), method: init.method, headers: init.headers, body: init.body });
      const u = new URL(url);

      if (u.pathname.endsWith('/oauth/access_token')) {
        const params = new URLSearchParams(init.body);
        if (params.get('grant_type') === 'fb_exchange_token') {
          return new Response(
            JSON.stringify({ access_token: userToken, token_type: 'bearer', expires_in: 5184000 }),
            { status: 200 }
          );
        }
        return new Response(
          JSON.stringify({ access_token: 'short_tok_123', token_type: 'bearer', expires_in: 3600 }),
          { status: 200 }
        );
      }

      if (u.pathname.endsWith('/debug_token')) {
        return new Response(
          JSON.stringify({
            data: {
              is_valid: true,
              user_id: 'fb_u_1',
              scopes: ['pages_show_list', 'pages_manage_posts'],
              expires_at: Math.floor(Date.now() / 1000) + 86400 * 30,
            },
          }),
          { status: 200 }
        );
      }

      if (u.pathname.endsWith('/me/accounts')) {
        const after = u.searchParams.get('after');
        if (!after) {
          return new Response(
            JSON.stringify({
              data: [{ id: 'p1', name: 'Page 1', access_token: 'ptok_1', tasks: ['MANAGE'] }],
              paging: {
                // Giả lập Meta trả access_token trong paging.next để test client tự bóc bỏ khỏi URL
                next: 'https://graph.facebook.com/v22.0/me/accounts?after=cursor_2&access_token=SHOULD_BE_STRIPPED',
              },
            }),
            { status: 200 }
          );
        }
        return new Response(
          JSON.stringify({
            data: [{ id: 'p2', name: 'Page 2', access_token: 'ptok_2', tasks: ['CREATE_CONTENT'] }],
          }),
          { status: 200 }
        );
      }

      return new Response(JSON.stringify({ error: { message: 'Unexpected', code: 999 } }), {
        status: 400,
      });
    };

    const client = createGraphClient({ config, fetchImpl: mockFetch });

    const shortTok = await client.exchangeCodeForShortLivedToken({
      code: 'oauth_code_1',
      redirectUri: config.FB_OAUTH_REDIRECT_URI,
    });
    assert.equal(shortTok.access_token, 'short_tok_123');
    // Tuyệt đối không có client_secret hoặc access_token trên URL query
    assert.equal(new URL(calls[0].url).search, '');
    assert.equal(calls[0].method, 'POST');
    assert.equal(calls[0].headers['Content-Type'], 'application/x-www-form-urlencoded');
    assert.ok(calls[0].body.includes('client_secret='));

    const longTok = await client.exchangeForLongLivedUserToken({
      shortLivedToken: shortTok.access_token,
    });
    assert.equal(longTok.access_token, userToken);
    assert.equal(new URL(calls[1].url).search, '');

    const pages = await client.listAllManagedPages({ userAccessToken: userToken });
    assert.equal(pages.length, 2);
    assert.deepEqual(
      pages.map((p) => p.id),
      ['p1', 'p2']
    );

    // Kiểm tra Bearer + appsecret_proof và URL paging.next đã bị strip access_token
    for (const c of calls.slice(2)) {
      assert.equal(c.headers.Authorization, `Bearer ${userToken}`);
      const u = new URL(c.url);
      assert.equal(u.searchParams.get('appsecret_proof'), expectedProof);
      assert.equal(u.searchParams.get('access_token'), null);
    }
  });

  it('4. GraphClient từ chối paging.next khác origin và bọc lỗi GraphApiError sạch sẽ', async () => {
    const config = makeUnitConfig();
    const ssrfClient = createGraphClient({
      config,
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            data: [],
            paging: { next: 'https://evil.attacker.example/steal-bearer' },
          }),
          { status: 200 }
        ),
    });

    await assert.rejects(
      () => ssrfClient.listAllManagedPages({ userAccessToken: 'tok_123' }),
      (err) => err instanceof GraphApiError && err.code === 'GRAPH_API_INVALID_PAGINATION_URL'
    );
  });

  it('5. listPublishedPosts hỗ trợ after cursor, lấy full_picture và trả về { items, paging }', async () => {
    const config = makeUnitConfig();
    const calls = [];
    const pageToken = 'EAAG_page_token_mock_xyz';
    const expectedProof = computeAppSecretProof(pageToken, config.FB_APP_SECRET);

    const client = createGraphClient({
      config,
      fetchImpl: async (url, init) => {
        calls.push({ url: String(url), headers: init.headers });
        const u = new URL(String(url));
        const after = u.searchParams.get('after');

        if (!after) {
          return new Response(
            JSON.stringify({
              data: [
                {
                  id: '111_222',
                  message: 'Bài viết cũ 1',
                  created_time: '2026-10-01T10:00:00+0000',
                  permalink_url: 'https://www.facebook.com/111/posts/222',
                  full_picture: 'https://scontent.example.com/img1.jpg',
                  attachments: {
                    data: [
                      {
                        media_type: 'photo',
                        media: { image: { src: 'https://scontent.example.com/img1.jpg' } },
                        url: 'https://www.facebook.com/111/photos/222',
                      },
                    ],
                  },
                  reactions: { summary: { total_count: 12 } },
                  comments: { summary: { total_count: 4 } },
                  shares: { count: 2 },
                },
              ],
              paging: {
                cursors: { before: 'b1', after: 'after_cursor_1' },
                next: 'https://graph.facebook.com/v22.0/111/published_posts?after=after_cursor_1',
              },
            }),
            { status: 200 }
          );
        }

        return new Response(
          JSON.stringify({
            data: [
              {
                id: '111_333',
                message: 'Bài viết cũ 2',
                created_time: '2026-09-25T08:00:00+0000',
                permalink_url: 'https://www.facebook.com/111/posts/333',
              },
            ],
            paging: {
              cursors: { before: 'b2', after: 'after_cursor_2' },
            },
          }),
          { status: 200 }
        );
      },
    });

    const page1 = await client.listPublishedPosts({
      fbPageId: '111',
      pageAccessToken: pageToken,
      limit: 5,
    });
    assert.equal(page1.items.length, 1);
    assert.equal(page1.items[0].full_picture, 'https://scontent.example.com/img1.jpg');
    assert.equal(page1.items[0].reactions?.summary?.total_count, 12);
    assert.equal(page1.items[0].comments?.summary?.total_count, 4);
    assert.equal(page1.items[0].shares?.count, 2);
    assert.deepEqual(page1.paging, {
      next_cursor: 'after_cursor_1',
      has_more: true,
    });

    const url1 = new URL(calls[0].url);
    assert.equal(url1.pathname, '/v22.0/111/published_posts');
    assert.equal(
      url1.searchParams.get('fields'),
      'id,message,created_time,permalink_url,full_picture,attachments{media_type,media,url},reactions.summary(total_count).limit(0),comments.summary(total_count).limit(0),shares'
    );
    assert.equal(url1.searchParams.get('limit'), '5');
    assert.equal(url1.searchParams.get('after'), null);
    assert.equal(url1.searchParams.get('appsecret_proof'), expectedProof);
    assert.equal(calls[0].headers.Authorization, `Bearer ${pageToken}`);

    const page2 = await client.listPublishedPosts({
      fbPageId: '111',
      pageAccessToken: pageToken,
      limit: 5,
      after: page1.paging.next_cursor,
    });
    assert.equal(page2.items.length, 1);
    assert.equal(page2.items[0].id, '111_333');
    // Có after cursor nhưng không có paging.next -> vẫn xác định has_more nếu paging không đặt next: null,
    // kiểm tra trường after đã được truyền đúng lên URL query
    const url2 = new URL(calls[1].url);
    assert.equal(url2.searchParams.get('after'), 'after_cursor_1');
  });

  it('6. getNodePermalink lấy permalink_url (chuẩn hóa relative path /page/videos/id)', async () => {
    const config = makeUnitConfig();
    const calls = [];
    const pageToken = 'EAAG_page_token_mock_xyz';

    const client = createGraphClient({
      config,
      fetchImpl: async (url, init) => {
        calls.push({ url: String(url), headers: init.headers });
        const u = new URL(String(url));
        if (u.pathname.endsWith('/99887766')) {
          return new Response(
            JSON.stringify({ id: '99887766', permalink_url: '/111/videos/99887766/' }),
            { status: 200 }
          );
        }
        return new Response(
          JSON.stringify({ id: '111_222', permalink_url: 'https://www.facebook.com/111/posts/222' }),
          { status: 200 }
        );
      },
    });

    const videoPermalink = await client.getNodePermalink({
      nodeId: '99887766',
      pageAccessToken: pageToken,
    });
    assert.equal(videoPermalink, 'https://www.facebook.com/111/videos/99887766/');

    const postPermalink = await client.getNodePermalink({
      nodeId: '111_222',
      pageAccessToken: pageToken,
    });
    assert.equal(postPermalink, 'https://www.facebook.com/111/posts/222');

    const reqUrl = new URL(calls[0].url);
    assert.equal(reqUrl.searchParams.get('fields'), 'permalink_url');
    assert.equal(calls[0].headers.Authorization, `Bearer ${pageToken}`);
  });

  it('7. publishVideoResumable dùng host graph-video.facebook.com, poll getVideoStatus và trả permalink_url', async () => {
    const config = makeUnitConfig();
    const calls = [];
    const pageToken = 'EAAG_page_token_mock_xyz';
    let statusCalls = 0;

    const client = createGraphClient({
      config,
      videoStatusPollIntervalMs: 1,
      fetchImpl: async (url, init) => {
        const u = new URL(String(url));
        const method = (init.method || 'GET').toUpperCase();
        calls.push({ url: u.toString(), origin: u.origin, pathname: u.pathname, method });

        if (method === 'POST' && u.pathname.endsWith('/111/videos')) {
          const phase =
            init.body instanceof FormData
              ? init.body.get('upload_phase')
              : new URLSearchParams(String(init.body || '')).get('upload_phase');
          if (phase === 'start') {
            return new Response(
              JSON.stringify({
                upload_session_id: 'sess_v_1',
                video_id: '77665544',
                start_offset: '0',
                end_offset: '8',
              }),
              { status: 200 }
            );
          }
          if (phase === 'transfer') {
            return new Response(JSON.stringify({ start_offset: '8', end_offset: '8' }), {
              status: 200,
            });
          }
          if (phase === 'finish') {
            return new Response(JSON.stringify({ success: true }), { status: 200 });
          }
        }

        if (method === 'GET' && u.pathname.endsWith('/77665544')) {
          statusCalls += 1;
          assert.equal(u.origin, 'https://graph.facebook.com');
          assert.equal(u.searchParams.get('fields'), 'id,status,permalink_url,published');
          if (statusCalls === 1) {
            return new Response(
              JSON.stringify({
                id: '77665544',
                status: { video_status: 'processing' },
                published: false,
              }),
              { status: 200 }
            );
          }
          return new Response(
            JSON.stringify({
              id: '77665544',
              status: { video_status: 'ready', publishing_phase: { status: 'complete' } },
              permalink_url: '/111/videos/77665544/',
              published: true,
            }),
            { status: 200 }
          );
        }

        return new Response(JSON.stringify({ error: { message: 'Unexpected URL' } }), { status: 404 });
      },
    });

    const res = await client.publishVideoResumable({
      fbPageId: '111',
      pageAccessToken: pageToken,
      videoBuffer: Buffer.from('01234567'),
      title: 'Demo Video',
      published: true,
    });

    assert.equal(res.id, '77665544');
    assert.equal(res.permalink_url, 'https://www.facebook.com/111/videos/77665544/');
    assert.equal(statusCalls, 2);
    const uploadCalls = calls.filter((c) => c.method === 'POST');
    assert.equal(uploadCalls.length, 3);
    for (const c of uploadCalls) {
      assert.equal(c.origin, 'https://graph-video.facebook.com');
      assert.equal(c.pathname, '/v22.0/111/videos');
    }
  });

  it('8. publishVideoResumable ném GraphApiError khi Meta báo video_status=error hoặc publishing_phase=error', async () => {
    const config = makeUnitConfig();
    const pageToken = 'EAAG_page_token_mock_xyz';

    const makeClient = (statusPayload) =>
      createGraphClient({
        config,
        videoStatusPollIntervalMs: 1,
        fetchImpl: async (url, init) => {
          const u = new URL(String(url));
          const method = (init.method || 'GET').toUpperCase();
          if (method === 'POST' && u.pathname.endsWith('/111/videos')) {
            const fileUrl =
              init.body instanceof FormData
                ? null
                : new URLSearchParams(String(init.body || '')).get('file_url');
            if (fileUrl) {
              assert.equal(u.origin, 'https://graph-video.facebook.com');
              return new Response(JSON.stringify({ id: '88776655' }), { status: 200 });
            }
          }
          if (method === 'GET' && u.pathname.endsWith('/88776655')) {
            assert.equal(u.origin, 'https://graph.facebook.com');
            return new Response(JSON.stringify({ id: '88776655', status: statusPayload }), {
              status: 200,
            });
          }
          return new Response(JSON.stringify({ error: { message: 'Unexpected URL' } }), { status: 404 });
        },
      });

    await assert.rejects(
      () =>
        makeClient({
          video_status: 'error',
          processing_phase: { status: 'error', errors: [{ message: 'Invalid codec' }] },
        }).publishVideoResumable({
          fbPageId: '111',
          pageAccessToken: pageToken,
          videoUrl: 'https://cdn.example.com/bad.mp4',
          published: true,
        }),
      (err) => err instanceof GraphApiError && err.code === 'FB_VIDEO_PROCESSING_ERROR' && err.message.includes('Invalid codec')
    );

    await assert.rejects(
      () =>
        makeClient({
          video_status: 'ready',
          publishing_phase: { status: 'error', errors: [{ message: 'Publish policy blocked' }] },
        }).publishVideoResumable({
          fbPageId: '111',
          pageAccessToken: pageToken,
          videoUrl: 'https://cdn.example.com/blocked.mp4',
          published: true,
        }),
      (err) =>
        err instanceof GraphApiError &&
        err.code === 'FB_VIDEO_PROCESSING_ERROR' &&
        err.message.includes('Publish policy blocked')
    );
  });
});
