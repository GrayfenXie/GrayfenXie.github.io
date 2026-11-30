// api/log.js —— 访客记录：写入 Neon(Postgres)，再签名调用 wxsend 推送微信提醒
import { neon } from '@neondatabase/serverless';

export const config = { runtime: 'edge' };

const SITE = 'https://www.grayfen.cn';
// 过滤爬虫 / 截图服务
const BOT_UA = /vercel-screenshot|bot|spider|crawl|headless|python-requests|curl|wget/i;
// 同一 IP 在该窗口内只记一条，0 表示不去重
const DEDUPE_MINUTES = Number(process.env.LOG_DEDUPE_MINUTES ?? 30);

function getClientIp(req) {
  const xff = req.headers.get('x-forwarded-for');
  if (xff) return xff.split(',')[0].trim();
  return req.headers.get('x-real-ip') || 'unknown';
}

async function hmacHex(key, msg) {
  const enc = new TextEncoder();
  const k = await crypto.subtle.importKey(
    'raw', enc.encode(key),
    { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']
  );
  const sig = await crypto.subtle.sign('HMAC', k, enc.encode(msg));
  return [...new Uint8Array(sig)].map(b => b.toString(16).padStart(2, '0')).join('');
}

// 腾讯位置服务：IP -> 归属地
async function getIpGeo(ip) {
  const key = process.env.TX_MAP_KEY;
  if (!key || !ip || ip === 'unknown' || ip === '::1' || ip.startsWith('127.')) return null;
  try {
    const res = await fetch(
      `https://apis.map.qq.com/ws/location/v1/ip?ip=${encodeURIComponent(ip)}&key=${key}`
    );
    const data = await res.json();
    if (data.status === 0) {
      const { nation, province, city, district } = data.result.ad_info;
      const isp = district && district !== city ? district : '';
      return {
        country: nation || null,
        province: province || null,
        city: city || null,
        isp: isp || null,
        text: `${nation || ''} ${province || ''} ${city || ''} ${isp || ''}`.trim(),
      };
    }
    console.warn('geo status !== 0:', data.status, data.message);
  } catch (e) {
    console.warn('geo failed', e);
  }
  return null;
}

// 写库：DATABASE_URL 未配置时只跳过入库，不影响微信推送
async function saveVisit(row) {
  const url = process.env.DATABASE_URL;
  if (!url) {
    console.warn('DATABASE_URL not set, skip db');
    return 'skipped';
  }
  const sql = neon(url);

  // 按 IP 去重：窗口内已有记录就不再插入，一条语句完成，避免并发漏判
  if (DEDUPE_MINUTES > 0) {
    const rows = await sql`
      INSERT INTO visits (ip, ua, referer, path, country, province, city, isp)
      SELECT ${row.ip}, ${row.ua}, ${row.referer}, ${row.path},
             ${row.country}, ${row.province}, ${row.city}, ${row.isp}
      WHERE NOT EXISTS (
        SELECT 1 FROM visits
        WHERE ip = ${row.ip}
          AND created_at > now() - make_interval(mins => ${DEDUPE_MINUTES})
      )
      RETURNING id
    `;
    return rows.length ? 'ok' : 'duplicate';
  }

  await sql`
    INSERT INTO visits (ip, ua, referer, path, country, province, city, isp)
    VALUES (
      ${row.ip}, ${row.ua}, ${row.referer}, ${row.path},
      ${row.country}, ${row.province}, ${row.city}, ${row.isp}
    )
  `;
  return 'ok';
}

export default async function handler(req) {
  const ip = getClientIp(req);
  const ua = req.headers.get('user-agent') || 'unknown';
  if (BOT_UA.test(ua)) {
    return new Response('bot ignored', { status: 200 });
  }

  // 来源页面：优先前端显式传的 path，其次从 Referer 解析
  const referer = req.headers.get('referer') || '';
  let path = '';
  try {
    const qPath = new URL(req.url).searchParams.get('path');
    if (qPath) path = qPath;
    else if (referer) path = new URL(referer).pathname;
  } catch (e) {
    /* 忽略解析失败 */
  }

  const geo = await getIpGeo(ip);

  const row = {
    ip,
    ua,
    referer,
    path,
    country: geo?.country || null,
    province: geo?.province || null,
    city: geo?.city || null,
    isp: geo?.isp || null,
  };

  try {
    await saveVisit(row);
  } catch (e) {
    console.error('db insert failed', e);
  }

  // 微信提醒：配置了 INTERNAL_KEY 就对参数签名，wxsend 侧强制校验；
  // 未配置则不带签名直接推送（wxsend 侧也不校验）
  try {
    const internalKey = process.env.INTERNAL_KEY;
    const params = new URLSearchParams({ ip, ua });

    if (internalKey) {
      const ts = Date.now();
      const msg = `${ts}|${ip}|${ua}|${geo?.text || ''}`;
      const sig = await hmacHex(internalKey, msg);
      params.set('ts', String(ts));
      params.set('sig', sig);
    }

    if (geo?.text) params.set('geo', geo.text);
    await fetch(`${SITE}/api/wxsend?${params.toString()}`);
  } catch (e) {
    console.warn('wx push failed', e);
  }

  return new Response('ok', { status: 200 });
}
