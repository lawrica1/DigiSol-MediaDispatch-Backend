/**
 * Sandbox platforms: one in-process fake of the 11 platform APIs, answering with the documented response
 * shapes. Used by the worker integration tests, the E2E suite and local demos (CONNECTORS_MODE=sandbox).
 * The API refuses to start in sandbox mode when NODE_ENV=production.
 *
 * Failure injection for testing Fix & retry: put one of these markers in the post text
 *   [fail:validation] [fail:rate] [fail:auth] [fail:outage] [fail:once-outage]
 * and [fail:network]: the connection drops after the request was sent (the platform may have received it).
 */

let seq = 0;
const nextId = () => `${Date.now().toString(36)}${(++seq).toString(36).padStart(4, '0')}`;
const onceSeen = new Set<string>();

type Reply = { status?: number; json?: unknown; headers?: Record<string, string> };

function failure(host: string, kind: string): Reply {
  const status = kind === 'rate' ? 429 : kind === 'auth' ? 401 : kind.endsWith('outage') ? 503 : 400;
  if (host.includes('facebook') || host.includes('threads')) {
    const code = kind === 'rate' ? 4 : kind === 'auth' ? 190 : kind.endsWith('outage') ? 2 : 100;
    return { status, json: { error: { code, message: `sandbox ${kind}`, type: 'OAuthException' } } };
  }
  if (host.includes('telegram')) {
    return {
      status,
      json: {
        ok: false,
        error_code: status,
        description: `sandbox ${kind}`,
        ...(kind === 'rate' ? { parameters: { retry_after: 2 } } : {}),
      },
    };
  }
  return {
    status,
    json: { error: { message: `sandbox ${kind}` }, title: `sandbox ${kind}` },
    headers: kind === 'rate' ? { 'retry-after': '2' } : {},
  };
}

/** Stable pseudo-random numbers so sandbox insights look real and repeat between runs. */
function stable(key: string, min: number, max: number): number {
  let h = 2166136261;
  for (let i = 0; i < key.length; i++) h = Math.imul(h ^ key.charCodeAt(i), 16777619);
  return min + (Math.abs(h) % (max - min + 1));
}
const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();

function metaInsights(u: URL): Reply {
  const id = u.pathname.split('/').slice(-2)[0]!;
  const metrics = (u.searchParams.get('metric') ?? '').split(',').filter(Boolean);
  const since = Number(u.searchParams.get('since') ?? 0);
  const until = Number(u.searchParams.get('until') ?? 0);
  const days = since && until ? Math.max(1, Math.min(93, Math.round((until - since) / 86400))) : 1;
  return {
    json: {
      data: metrics.map((name) => ({
        name,
        period: 'day',
        values: Array.from({ length: days }, (_, i) => {
          const end = new Date(
            ((until || Math.floor(Date.now() / 1000)) - (days - 1 - i) * 86400) * 1000,
          ).toISOString();
          return {
            value: stable(
              `${id}:${name}:${end.slice(0, 10)}`,
              name.includes('follow') ? 0 : 40,
              name.includes('follow') ? 12 : 900,
            ),
            end_time: end,
          };
        }),
      })),
    },
  };
}

function route(method: string, u: URL, body: string): Reply {
  const h = u.host;
  const p = u.pathname;
  // LinkedIn little text escapes brackets (\[ ... \]), so allow backslashes around the marker.
  const fail = /\\*\[fail:([a-z-]+)\\*\]/.exec(body)?.[1];
  const isPublish =
    method !== 'GET' &&
    /\/(feed|photos|videos|video_reels|media|threads|messages|tweets|posts|localPosts|pins|sendMessage|sendPhoto|sendVideo|sendMediaGroup|video\/init|initialize)\b/.test(
      p,
    ) &&
    !p.includes('oauth');
  if (fail && isPublish) {
    if (fail === 'once-outage') {
      const key = body.slice(0, 200);
      if (!onceSeen.has(key)) {
        onceSeen.add(key);
        return failure(h, 'outage');
      }
    } else {
      return failure(h, fail);
    }
  }

  // ---- Meta Graph (Facebook, Instagram, WhatsApp) and Threads
  if (h.includes('facebook.com') || h.includes('threads.net')) {
    if (p.includes('access_token'))
      return { json: { access_token: `sbx-${nextId()}`, expires_in: 5_184_000, user_id: 'th-user-1' } };
    if (p.endsWith('/me/accounts'))
      return {
        json: {
          data: [
            {
              id: 'pg-mboa-1',
              name: 'Mboa Foods SARL',
              access_token: 'sbx-page-token',
              tasks: ['CREATE_CONTENT', 'MANAGE'],
              instagram_business_account: { id: 'ig-mboa-1', username: 'mboafoods.demo', name: 'Mboa Foods' },
            },
          ],
        },
      };
    if (p.endsWith('/debug_token'))
      return {
        json: {
          data: { granular_scopes: [{ scope: 'whatsapp_business_management', target_ids: ['waba-1'] }] },
        },
      };
    if (p.endsWith('/phone_numbers'))
      return {
        json: {
          data: [
            { id: 'wa-phone-1', display_phone_number: '+237 6 00 00 00 00', verified_name: 'Mboa Foods' },
          ],
        },
      };
    if (p.endsWith('/content_publishing_limit'))
      return { json: { data: [{ quota_usage: 0, config: { quota_total: 100 } }] } };
    // engagement (3.4): insights, comments, conversations, replies
    if (p.endsWith('/insights')) return metaInsights(u);
    if (p.endsWith('/conversations'))
      return {
        json: {
          data: [
            {
              id: `conv-${p.split('/')[2]}-1`,
              messages: {
                data: [
                  {
                    id: `msg-${p.split('/')[2]}-2`,
                    message: 'Bonjour, livrez-vous à Buea ce week-end ?',
                    created_time: ago(30),
                    from: { id: 'cust-amina', name: 'Amina N.', username: 'amina.demo' },
                  },
                  {
                    id: `msg-${p.split('/')[2]}-1`,
                    message: 'Hello!',
                    created_time: ago(40),
                    from: { id: 'cust-amina', name: 'Amina N.', username: 'amina.demo' },
                  },
                ],
              },
            },
          ],
        },
      };
    if (p.endsWith('/comments') && method === 'GET') {
      const obj = p.split('/')[2]!;
      const ig = (u.searchParams.get('fields') ?? '').includes('timestamp');
      const c = (id: string, text: string, who: string, mins: number) =>
        ig
          ? { id, text, timestamp: ago(mins), username: who, from: { id: `u-${who}`, username: who } }
          : { id, message: text, created_time: ago(mins), from: { id: `u-${who}`, name: who } };
      const top = c(`cm-${obj}-1`, 'How much is the family pack? Price for Limbe?', 'Ebot T.', 55);
      const reply = c(`cm-${obj}-2`, 'Me too, I wan know di price', 'Ngozi K.', 50);
      return {
        json: {
          data: [
            ig ? { ...top, replies: { data: [reply] } } : { ...top, comments: { data: [reply] } },
            c(`cm-${obj}-3`, 'This scam? I paid and nothing came', 'Paul M.', 20),
          ],
        },
      };
    }
    if ((p.endsWith('/comments') || p.endsWith('/replies')) && method === 'POST')
      return { json: { id: `cr-${nextId()}` } };
    if (p.endsWith('/messages') && body.includes('"recipient"'))
      return { json: { recipient_id: 'cust', message_id: `mid.${nextId()}` } };
    if (p.endsWith('/photos')) {
      const id = nextId();
      return { json: { id, post_id: `pg-mboa-1_${id}` } };
    }
    if (p.endsWith('/feed')) return { json: { id: `pg-mboa-1_${nextId()}` } };
    if (p.endsWith('/videos')) return { json: { id: `vid-${nextId()}` } };
    if (p.endsWith('/video_reels')) return { json: { video_id: `reel-${nextId()}`, success: true } };
    if (h.startsWith('rupload')) return { json: { success: true } };
    if ((p.endsWith('/media') || p.endsWith('/threads')) && method === 'GET') return { json: { data: [] } };
    if (p.endsWith('/media') || p.endsWith('/threads')) return { json: { id: `ctr-${nextId()}` } };
    if (p.endsWith('/media_publish') || p.endsWith('/threads_publish'))
      return { json: { id: `m-${nextId()}` } };
    if (p.endsWith('/messages'))
      return { json: { messaging_product: 'whatsapp', messages: [{ id: `wamid.${nextId()}` }] } };
    if (p.endsWith('/published_posts')) return { json: { data: [] } };
    const fields = u.searchParams.get('fields') ?? '';
    if (fields.includes('status_code')) return { json: { status_code: 'FINISHED' } };
    if (fields === 'status,error_message') return { json: { status: 'FINISHED' } };
    if (fields.includes('status,permalink_url'))
      return { json: { status: { video_status: 'ready' }, permalink_url: `/watch/?v=${p.slice(1)}` } };
    if (fields.includes('permalink')) return { json: { permalink: `https://sandbox.example/p${p}` } };
    if (p.endsWith('/me')) return { json: { id: 'th-user-1', username: 'mboafoods.demo' } };
    return { json: { id: p.split('/').pop() } };
  }

  // ---- X
  if (h === 'api.x.com') {
    if (p.endsWith('/oauth2/token'))
      return {
        json: {
          access_token: `sbx-${nextId()}`,
          refresh_token: `sbx-r-${nextId()}`,
          expires_in: 7200,
          scope: 'tweet.read tweet.write users.read media.write offline.access',
        },
      };
    if (p.endsWith('/users/me'))
      return { json: { data: { id: 'x-user-1', name: 'Mboa Foods', username: 'mboafoods_demo' } } };
    if (p.endsWith('/media/upload/initialize')) return { json: { data: { id: `xm-${nextId()}` } } };
    if (p.endsWith('/append')) return { status: 204 };
    if (p.endsWith('/finalize'))
      return { json: { data: { id: p.split('/')[4], processing_info: { state: 'succeeded' } } } };
    if (p.endsWith('/media/metadata')) return { json: { data: { associated_metadata: true } } };
    if (p.endsWith('/media/upload')) return { json: { data: { processing_info: { state: 'succeeded' } } } };
    if (p.endsWith('/tweets') && method === 'GET')
      return {
        json: {
          data: (u.searchParams.get('ids') ?? '')
            .split(',')
            .filter(Boolean)
            .map((id) => ({
              id,
              public_metrics: {
                impression_count: stable(`${id}:imp`, 100, 4000),
                like_count: stable(`${id}:l`, 0, 80),
                reply_count: stable(`${id}:r`, 0, 20),
                retweet_count: stable(`${id}:rt`, 0, 15),
                quote_count: 0,
              },
            })),
        },
      };
    if (p.endsWith('/mentions'))
      return {
        json: {
          data: [
            {
              id: `m${nextId()}`,
              text: '@mboafoods_demo is the Buea shop open on Sunday?',
              author_id: 'x-cust-1',
              created_at: ago(15),
              conversation_id: 'conv-x-1',
            },
          ],
          includes: { users: [{ id: 'x-cust-1', username: 'buea_foodie', name: 'Buea Foodie' }] },
        },
      };
    if (p.endsWith('/tweets'))
      return { status: 201, json: { data: { id: `${Date.now()}${seq++}`, text: 'ok' } } };
  }

  // ---- LinkedIn
  if (h.endsWith('linkedin.com')) {
    if (p.endsWith('/accessToken'))
      return {
        json: {
          access_token: `sbx-${nextId()}`,
          expires_in: 5_184_000,
          scope:
            'openid,profile,w_member_social,w_organization_social,r_organization_social,rw_organization_admin',
        },
      };
    if (p.endsWith('/userinfo')) return { json: { sub: 'li-member-1', name: 'Demo Member' } };
    if (p.endsWith('/organizationAcls'))
      return { json: { elements: [{ organization: 'urn:li:organization:9900001', state: 'APPROVED' }] } };
    if (p.includes('/organizations/'))
      return { json: { localizedName: 'Mboa Foods SARL', vanityName: 'mboa-foods-demo' } };
    if (p.endsWith('/images'))
      return {
        json: {
          value: {
            uploadUrl: 'https://www.linkedin.com/dms-uploads/sandbox-image',
            image: `urn:li:image:${nextId()}`,
          },
        },
      };
    if (p.includes('/dms-uploads/')) return { status: 201, headers: { etag: `etag-${nextId()}` } };
    if (p.endsWith('/videos') && method === 'POST' && u.search.includes('initializeUpload'))
      return {
        json: {
          value: {
            video: `urn:li:video:${nextId()}`,
            uploadToken: '',
            uploadInstructions: Array.from({ length: 200 }, (_, i) => ({
              uploadUrl: `https://www.linkedin.com/dms-uploads/sandbox-video-${i}`,
              firstByte: i * 4194304,
              lastByte: (i + 1) * 4194304 - 1,
            })),
          },
        },
      };
    if (p.endsWith('/videos')) return { json: {} };
    if (p.includes('/videos/')) return { json: { status: 'AVAILABLE' } };
    if (p.endsWith('/organizationalEntityShareStatistics')) {
      const shares = /shares=List\(([^)]*)\)/.exec(decodeURIComponent(u.search))?.[1]?.split(',') ?? [];
      return {
        json: {
          elements: shares.map((s) => ({
            share: s,
            totalShareStatistics: {
              impressionCount: stable(`${s}:i`, 200, 3000),
              clickCount: stable(`${s}:c`, 5, 90),
              likeCount: stable(`${s}:l`, 1, 60),
              commentCount: stable(`${s}:cm`, 0, 9),
              shareCount: stable(`${s}:s`, 0, 6),
            },
          })),
        },
      };
    }
    if (p.includes('/socialActions/') && p.endsWith('/comments') && method === 'GET') {
      const obj = decodeURIComponent(p.split('/socialActions/')[1]!.replace('/comments', ''));
      return {
        json: {
          elements: [
            {
              commentUrn: `urn:li:comment:(${obj},1)`,
              actor: 'urn:li:person:demo1',
              message: { text: 'Do you install in Kumba too?' },
              created: { time: Date.now() - 45 * 60_000 },
            },
          ],
        },
      };
    }
    if (p.includes('/socialActions/') && method === 'POST')
      return { status: 201, json: { commentUrn: `urn:li:comment:(x,${nextId()})` } };
    if (p.endsWith('/posts') && method === 'POST')
      return { status: 201, headers: { 'x-restli-id': `urn:li:share:${Date.now()}${seq++}` } };
    if (p.endsWith('/posts')) return { json: { elements: [] } };
  }

  // ---- TikTok
  if (h === 'open.tiktokapis.com') {
    const ok = { error: { code: 'ok', message: '' } };
    if (p.endsWith('/oauth/token/'))
      return {
        json: {
          access_token: `sbx-${nextId()}`,
          refresh_token: `sbx-r-${nextId()}`,
          expires_in: 86400,
          open_id: 'tt-open-1',
          scope: 'user.info.basic,video.publish,video.upload',
        },
      };
    if (p.endsWith('/user/info/'))
      return {
        json: {
          data: { user: { open_id: 'tt-open-1', display_name: 'Mboa Foods', username: 'mboafoods.demo' } },
          ...ok,
        },
      };
    if (p.endsWith('/creator_info/query/'))
      return {
        json: {
          data: {
            privacy_level_options: ['PUBLIC_TO_EVERYONE', 'MUTUAL_FOLLOW_FRIENDS', 'SELF_ONLY'],
            max_video_post_duration_sec: 600,
            comment_disabled: false,
            duet_disabled: false,
            stitch_disabled: false,
          },
          ...ok,
        },
      };
    if (p.endsWith('/video/init/')) return { json: { data: { publish_id: `v_pub_${nextId()}` }, ...ok } };
    if (p.endsWith('/status/fetch/'))
      return {
        json: { data: { status: 'PUBLISH_COMPLETE', publicaly_available_post_id: [Date.now()] }, ...ok },
      };
  }

  // ---- Google (OAuth, YouTube, Business Profile)
  if (h.endsWith('googleapis.com')) {
    if (h === 'youtubeanalytics.googleapis.com') {
      const s = new Date(`${u.searchParams.get('startDate')}T00:00:00Z`).getTime();
      const e = new Date(`${u.searchParams.get('endDate')}T00:00:00Z`).getTime();
      const rows = [];
      for (let d = s; d <= e && rows.length < 93; d += 86_400_000) {
        const k = new Date(d).toISOString().slice(0, 10);
        rows.push([
          k,
          stable(`yt:${k}:v`, 50, 700),
          stable(`yt:${k}:l`, 0, 40),
          stable(`yt:${k}:c`, 0, 8),
          stable(`yt:${k}:s`, 0, 5),
          stable(`yt:${k}:sub`, 0, 6),
        ]);
      }
      return { json: { rows } };
    }
    if (p.endsWith('/commentThreads'))
      return {
        json: {
          items: [
            {
              id: 'ytc-thread-1',
              snippet: {
                videoId: 'yt-demo',
                topLevelComment: {
                  id: 'ytc-1',
                  snippet: {
                    textOriginal: 'Great recipe! Wey I fit buy di spice?',
                    authorDisplayName: 'Chef Bih',
                    authorChannelId: { value: 'UC-viewer-1' },
                    publishedAt: ago(70),
                  },
                },
              },
            },
          ],
        },
      };
    if (p.endsWith('/youtube/v3/comments') && method === 'POST') return { json: { id: `ytr-${nextId()}` } };
    if (h === 'oauth2.googleapis.com')
      return {
        json: {
          access_token: `sbx-${nextId()}`,
          refresh_token: `sbx-r-${nextId()}`,
          expires_in: 3599,
          scope: 'https://www.googleapis.com/auth/youtube.upload',
        },
      };
    if (p === '/upload/youtube/v3/videos' && method === 'PUT')
      return { status: 201, json: { id: `yt${nextId()}` } };
    if (p.startsWith('/upload/youtube'))
      return {
        headers: { location: `https://www.googleapis.com/upload/youtube/v3/videos?upload_id=${nextId()}` },
        json: {},
      };
    if (p === '/upload/youtube/v3/videos' && method === 'PUT')
      return { status: 201, json: { id: `yt${nextId()}` } };
    if (p.endsWith('/channels'))
      return {
        json: {
          items: [
            {
              id: 'UC-mboa-demo',
              snippet: { title: 'Mboa Foods' },
              contentDetails: { relatedPlaylists: { uploads: 'UU-mboa-demo' } },
            },
          ],
        },
      };
    if (p.endsWith('/playlistItems')) return { json: { items: [] } };
    if (p.endsWith('/v1/accounts'))
      return { json: { accounts: [{ name: 'accounts/100', accountName: 'Mboa Foods' }] } };
    if (p.endsWith('/locations'))
      return {
        json: {
          locations: [
            { name: 'locations/200', title: 'Mboa Foods Buea', storefrontAddress: { locality: 'Buea' } },
          ],
        },
      };
    if (p.endsWith('/localPosts') && method === 'POST')
      return {
        json: {
          name: `accounts/100/locations/200/localPosts/${nextId()}`,
          state: 'LIVE',
          searchUrl: 'https://local.google.com/place?sandbox',
        },
      };
    if (p.endsWith('/localPosts')) return { json: { localPosts: [] } };
  }

  // ---- Pinterest
  if (h === 'api.pinterest.com') {
    if (p.endsWith('/oauth/token'))
      return {
        json: {
          access_token: `sbx-${nextId()}`,
          refresh_token: `sbx-r-${nextId()}`,
          expires_in: 2_592_000,
          scope: 'boards:read,pins:read,pins:write,user_accounts:read',
        },
      };
    if (p.endsWith('/user_account')) return { json: { username: 'mboafoods_demo', id: 'pin-user-1' } };
    if (p.endsWith('/boards'))
      return {
        json: {
          items: [
            { id: 'board-1', name: 'Recipes' },
            { id: 'board-2', name: 'Promotions' },
          ],
        },
      };
    if (p.endsWith('/pins') && method === 'POST')
      return { status: 201, json: { id: `${Date.now()}${seq++}` } };
    if (p.endsWith('/pins')) return { json: { items: [] } };
    if (p.endsWith('/media') && method === 'POST')
      return {
        status: 201,
        json: {
          media_id: `pm-${nextId()}`,
          upload_url: 'https://pinterest-media-upload.s3.amazonaws.com/',
          upload_parameters: { key: 'k' },
        },
      };
    if (p.includes('/media/')) return { json: { status: 'succeeded' } };
  }
  if (h === 'pinterest-media-upload.s3.amazonaws.com') return { status: 204 };

  // ---- Telegram
  if (h === 'api.telegram.org') {
    const m = p.split('/').pop();
    const chat = { id: -1001234567890, username: 'mboafoods_demo' };
    if (m === 'getMe')
      return { json: { ok: true, result: { id: 777, is_bot: true, username: 'DigiSolDispatchBot' } } };
    if (m === 'getChat')
      return { json: { ok: true, result: { ...chat, title: 'Mboa Foods News', type: 'channel' } } };
    if (m === 'getChatMember')
      return { json: { ok: true, result: { status: 'administrator', can_post_messages: true } } };
    if (m === 'sendMediaGroup') return { json: { ok: true, result: [{ message_id: ++seq, chat }] } };
    if (m?.startsWith('send')) return { json: { ok: true, result: { message_id: ++seq, chat } } };
  }

  return { status: 404, json: { error: { message: `sandbox has no route for ${method} ${h}${p}` } } };
}

async function bodyText(init?: RequestInit): Promise<string> {
  const b = init?.body;
  if (typeof b === 'string') return b;
  if (b instanceof URLSearchParams) return b.toString();
  if (b instanceof FormData) {
    let s = '';
    for (const [k, v] of b.entries()) if (typeof v === 'string') s += `${k}=${v}&`;
    return s;
  }
  return '';
}

export const sandboxFetch: typeof fetch = async (input, init) => {
  const url = new URL(
    typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url,
  );
  const method = (init?.method ?? 'GET').toUpperCase();
  const text = await bodyText(init);
  if (method !== 'GET' && /\\*\[fail:network\\*\]/.test(text))
    throw new TypeError('fetch failed (sandbox network drop)');
  const r = route(method, url, text);
  const headers = new Headers(r.headers);
  const status = r.status ?? 200;
  const noBody = status === 204 || status === 308 || r.json === undefined;
  if (!noBody) headers.set('content-type', 'application/json');
  return new Response(noBody ? null : JSON.stringify(r.json), { status, headers });
};
