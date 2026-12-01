import { load } from 'cheerio';
import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { Route } from '@/types';
import { config } from '@/config';
import logger from '@/utils/logger';
import cache from '@/utils/cache';
import ConfigNotFoundError from '@/errors/types/config-not-found';

const BASE_URL = 'https://hanime1.me';
const SUBSCRIPTIONS_URL = `${BASE_URL}/subscriptions`;

const DETAIL_CACHE_PREFIX = 'hanime1:detail:';
const CURL_TIMEOUT = 30;
const CURL_MAX_REDIRS = 5;
// 站点/代理对并发 TLS 握手比较敏感，详情页改为串行抓取
const DETAIL_CONCURRENCY = 1;
const CURL_RETRY_ARGS = ['--retry', '2', '--retry-all-errors', '--retry-delay', '1'];

interface Cookie {
    name: string;
    value: string;
}

interface SessionState {
    cookies: Cookie[];
    userAgent: string;
}

interface VideoItem {
    title: string;
    link: string | undefined;
    author: string;
    description: string;
}

interface DetailedVideoItem extends VideoItem {
    enclosure_url?: string;
    enclosure_length?: number;
    enclosure_type?: string;
}

interface DirectResult {
    html: string;
    status: number;
    effectiveUrl: string;
}

type DirectState = 'ok' | 'login' | 'challenge' | 'error';

const execFileAsync = promisify(execFile);

let configuredCookieSession: SessionState | null = null;

const parseCookieString = (cookieString: string): Cookie[] =>
    cookieString
        .split(';')
        .map((part) => part.trim())
        .filter(Boolean)
        .map((part) => {
            const separator = part.indexOf('=');
            return separator === -1 ? { name: '', value: part } : { name: part.slice(0, separator).trim(), value: part.slice(separator + 1).trim() };
        })
        .filter((cookie) => cookie.name);

// 用 cookie 文件而不是 -b "name=value"，避免凭据出现在进程参数和错误日志里
const writeCookieFile = async (cookies: Cookie[], cookiePath: string) => {
    const lines = ['# Netscape HTTP Cookie File'];
    for (const { name, value } of cookies) {
        lines.push(`.hanime1.me\tTRUE\t/\tTRUE\t0\t${name}\t${value}`);
    }
    await fs.writeFile(cookiePath, lines.join('\n') + '\n', { mode: 0o600 });
};

// 复用 RSSHub 的 PROXY_URI；curl 不会自动读取它，必须显式传参
const getProxyArgs = () => (config.proxyUri ? ['--proxy', config.proxyUri] : []);

// HANIME1_COOKIE 只从环境变量读取一次；Set-Cookie 的续期会合并到同一个内存会话里
const getCookieSession = (): SessionState | null => {
    if (!config.hanime1.cookie) {
        return null;
    }
    configuredCookieSession ??= {
        cookies: parseCookieString(config.hanime1.cookie),
        userAgent: config.hanime1.userAgent || config.trueUA,
    };
    return configuredCookieSession;
};

const mergeSetCookies = (session: SessionState, headers: string) => {
    for (const line of headers.split(/\r?\n/)) {
        const match = /^set-cookie:\s*([^=;]+)=([^;]*)/i.exec(line);
        if (!match) {
            continue;
        }
        const name = match[1].trim();
        const value = match[2].trim();
        const existing = session.cookies.find((cookie) => cookie.name === name);
        if (existing) {
            existing.value = value;
        } else if (name) {
            session.cookies.push({ name, value });
        }
    }
};

const isChallengePage = (html: string): boolean => {
    if (!html) {
        return false;
    }
    const lowerCaseHtml = html.toLowerCase();
    return (
        lowerCaseHtml.includes('cf-chl') ||
        lowerCaseHtml.includes('_cf_chl_opt') ||
        lowerCaseHtml.includes('just a moment...') ||
        lowerCaseHtml.includes('enable javascript and cookies') ||
        lowerCaseHtml.includes('you have been blocked') ||
        lowerCaseHtml.includes('error 1020')
    );
};

const isLoginPage = (html: string): boolean => {
    if (!html) {
        return false;
    }
    return /<form[^>]+action=["'][^"']*\/login/i.test(html) || (/name=["']email["']/.test(html) && /name=["']password["']/.test(html));
};

const classifyDirect = (result: DirectResult | null): DirectState => {
    if (!result) {
        return 'error';
    }
    if ([403, 429, 503].includes(result.status) || isChallengePage(result.html)) {
        return 'challenge';
    }
    if (result.effectiveUrl.includes('/login') || isLoginPage(result.html)) {
        return 'login';
    }
    return result.html ? 'ok' : 'error';
};

// 该站对 HTTPS 的 HTTP/1.1 与 Node 的 TLS 指纹都会直接 403，只有 curl 的 HTTP/2 能稳定带 cookie 通过
const fetchWithCurl = async (url: string, session: SessionState): Promise<DirectResult | null> => {
    const suffix = crypto.randomUUID();
    const headerPath = path.join(os.tmpdir(), `hanime1-${suffix}.hdr`);
    const bodyPath = path.join(os.tmpdir(), `hanime1-${suffix}.html`);
    const cookiePath = path.join(os.tmpdir(), `hanime1-${suffix}.cookies`);
    try {
        await writeCookieFile(session.cookies, cookiePath);
        const { stdout } = await execFileAsync(
            'curl',
            [
                '-sS',
                '-L',
                '--max-redirs',
                String(CURL_MAX_REDIRS),
                '--http2',
                '--compressed',
                '--connect-timeout',
                '10',
                '--max-time',
                String(CURL_TIMEOUT),
                ...CURL_RETRY_ARGS,
                ...getProxyArgs(),
                '-b',
                cookiePath,
                '-H',
                `user-agent: ${session.userAgent}`,
                '-H',
                `referer: ${BASE_URL}`,
                '-H',
                'accept: text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
                '-H',
                'accept-language: zh-CN,zh;q=0.9,en;q=0.8',
                '-D',
                headerPath,
                '-o',
                bodyPath,
                '-w',
                '%{http_code} %{url_effective}',
                url,
            ],
            { timeout: (CURL_TIMEOUT + 5) * 1000, maxBuffer: 1024 * 1024 }
        );
        const [statusText, effectiveUrl] = String(stdout).trim().split(/\s+/);
        const [html, headers] = await Promise.all([fs.readFile(bodyPath, 'utf8').catch(() => ''), fs.readFile(headerPath, 'utf8').catch(() => '')]);
        if (headers) {
            mergeSetCookies(session, headers);
        }
        return {
            html,
            status: Number.parseInt(statusText, 10) || 0,
            effectiveUrl: effectiveUrl || url,
        };
    } catch (error: any) {
        const detail =
            String(error.stderr ?? '')
                .trim()
                .split(/\r?\n/)
                .at(-1) || `exit ${error.code ?? 'unknown'}`;
        logger.warn(`curl request to ${url} failed: ${detail}`);
        return null;
    } finally {
        await Promise.all([fs.unlink(headerPath).catch(() => {}), fs.unlink(bodyPath).catch(() => {}), fs.unlink(cookiePath).catch(() => {})]);
    }
};

const getPage = async (url: string): Promise<{ html: string; userAgent: string }> => {
    const session = getCookieSession();
    if (!session) {
        throw new ConfigNotFoundError('Missing HANIME1_COOKIE.');
    }

    const direct = await fetchWithCurl(url, session);
    const state = classifyDirect(direct);
    if (state === 'ok' && direct) {
        return { html: direct.html, userAgent: session.userAgent };
    }
    if (state === 'login') {
        throw new Error('Hanime1 登录 cookie 已失效（请求被重定向到登录页），请更新 HANIME1_COOKIE');
    }
    if (state === 'challenge') {
        throw new Error('Hanime1 Cloudflare 验证失败（cf_clearance 失效或 IP/UA 不匹配），请更新 HANIME1_COOKIE');
    }
    throw new Error(`Failed to fetch ${url} from Hanime1: curl failed (network/TLS error, check connectivity or PROXY_URI)`);
};

const parseLastHeader = (headers: string, name: string) => {
    const values = headers
        .split(/\r?\n/)
        .filter((line) => line.toLowerCase().startsWith(`${name}:`))
        .map((line) => line.slice(line.indexOf(':') + 1).trim());
    return values.at(-1);
};

const lastStatus = (headers: string) => [...headers.matchAll(/^HTTP\/[\d.]+\s+(\d{3})/gm)].at(-1)?.[1];

const getContentLength = async (url: string, userAgent: string): Promise<number | undefined> => {
    const headerPath = path.join(os.tmpdir(), `hanime1-video-${crypto.randomUUID()}.hdr`);
    const request = async (extraArgs: string[]) => {
        const { stdout } = await execFileAsync(
            'curl',
            [
                '-sS',
                '-L',
                '--max-redirs',
                '3',
                '--http2',
                '--connect-timeout',
                '5',
                '--max-time',
                '20',
                ...getProxyArgs(),
                // 万一 CDN 忽略 Range 并返回全量内容，最多只读 1MB，避免白下载整部视频
                '--max-filesize',
                '1048576',
                '-H',
                `user-agent: ${userAgent}`,
                '-H',
                `referer: ${BASE_URL}`,
                '-D',
                headerPath,
                '-o',
                '/dev/null',
                '-w',
                '%{http_code}',
                ...extraArgs,
                url,
            ],
            { timeout: 25 * 1000, maxBuffer: 1024 * 1024 }
        );
        return String(stdout).trim();
    };
    const readHeaders = () => fs.readFile(headerPath, 'utf8').catch(() => '');

    try {
        // 该视频 CDN 对 HEAD 支持不稳定，优先用 Range 请求，从 Content-Range 里拿总大小
        const rangeStatus = await request(['-r', '0-0']);
        let headers = await readHeaders();
        const rangeTotal = parseLastHeader(headers, 'content-range')?.match(/\/(\d+)\s*$/)?.[1];
        if (rangeTotal) {
            return Number.parseInt(rangeTotal, 10);
        }
        let contentLength = parseLastHeader(headers, 'content-length');
        if (rangeStatus.startsWith('2') && contentLength) {
            const length = Number.parseInt(contentLength, 10);
            return Number.isNaN(length) ? undefined : length;
        }

        // 不支持 Range 时再退回 HEAD
        await request(['-I']);
        headers = await readHeaders();
        contentLength = parseLastHeader(headers, 'content-length');
        const length = Number.parseInt(contentLength ?? '', 10);
        return Number.isNaN(length) ? undefined : length;
    } catch (error: any) {
        // 即使 curl 因 --max-filesize 主动中断，响应头里也已经有完整 Content-Length
        const headers = await readHeaders();
        if (['200', '206', '416'].includes(lastStatus(headers) ?? '')) {
            const length = Number.parseInt(parseLastHeader(headers, 'content-length') ?? '', 10);
            if (!Number.isNaN(length)) {
                return length;
            }
        }
        logger.debug(`Failed to probe video content length for ${url}: ${error.message}`);
        return undefined;
    } finally {
        await fs.unlink(headerPath).catch(() => {});
    }
};

const fetchDetail = async (item: VideoItem): Promise<DetailedVideoItem> => {
    const link = item.link;
    if (!link) {
        return { ...item };
    }
    const cacheKey = `${DETAIL_CACHE_PREFIX}${link}`;
    const cached = await cache.get(cacheKey);
    if (cached) {
        try {
            const parsed = JSON.parse(cached) as DetailedVideoItem;
            // 旧版本可能缓存过没有 enclosure 的空详情，按未命中处理
            if (parsed?.enclosure_url) {
                return parsed;
            }
        } catch {
            // 缓存损坏时当作未命中
        }
    }

    const { html, userAgent } = await getPage(link);
    const $ = load(html);
    const video = $('video').first();
    const source = video.find('source[size="1080"]').first();
    const fallbackSource = video.find('source').first();
    const chosenSource = source.length > 0 ? source : fallbackSource;
    const videoLink = chosenSource.attr('src');
    const contentType = chosenSource.attr('type');
    const poster = video.attr('poster');
    const videoDescription = $('div.video-caption-text').first().text().trim();
    const image = poster ? `<img src="${poster}">` : item.description;

    if (!videoLink) {
        // 没有视频源时不缓存，避免把空详情锁死一小时，下次请求可以重新尝试
        return {
            ...item,
            description: image + videoDescription,
        };
    }

    const detail: DetailedVideoItem = {
        ...item,
        description: image + videoDescription,
        enclosure_url: videoLink,
        enclosure_length: await getContentLength(videoLink, userAgent),
        enclosure_type: contentType,
    };
    await cache.set(cacheKey, JSON.stringify(detail), config.cache.contentExpire);
    return detail;
};

const mapInChunks = <T, R>(items: T[], size: number, fn: (item: T) => Promise<R>): Promise<R[]> => {
    const run = async (start: number): Promise<R[]> => {
        if (start >= items.length) {
            return [];
        }
        const chunk = await Promise.all(items.slice(start, start + size).map((item) => fn(item)));
        const rest = await run(start + size);
        return [...chunk, ...rest];
    };
    return run(0);
};

const parseSubscriptions = (html: string, limit: number): VideoItem[] => {
    const $ = load(html);
    return $('.video-item-container')
        .toArray()
        .slice(0, limit)
        .map((node) => {
            const element = $(node);
            const title = element.find('.title').text().trim();
            const subtitle = element.find('.subtitle a').text().trim();
            const author = subtitle.split('•')[0]?.trim() || '';
            let link = element.find('.video-link').attr('href');
            const image = element.find('.main-thumb').attr('src');

            if (link && !link.startsWith('http')) {
                link = BASE_URL + link;
            }

            return {
                title,
                link,
                author,
                description: image ? `<img src="${image}">` : '',
            };
        });
};

const handler = async (ctx) => {
    if (!config.hanime1.cookie) {
        throw new ConfigNotFoundError('Missing HANIME1_COOKIE. Export cookies from a logged-in browser and set it in the env.');
    }

    const requestedLimit = Number.parseInt(ctx.req.param('limit') || '5', 10);
    const limit = Math.min(Math.max(Number.isNaN(requestedLimit) ? 5 : requestedLimit, 1), 20);

    const { html } = await getPage(SUBSCRIPTIONS_URL);
    const items = parseSubscriptions(html, limit);
    if (!items.length) {
        logger.warn('Hanime1 subscriptions page parsed no items, the HTML structure may have changed');
    }

    const detailedItems = (
        await mapInChunks(items, DETAIL_CONCURRENCY, async (item) => {
            try {
                return await fetchDetail(item);
            } catch (error: any) {
                logger.warn(`Failed to fetch Hanime1 video detail for ${item.link}: ${error.message}`);
                return null;
            }
        })
    ).filter((item): item is DetailedVideoItem => Boolean(item?.enclosure_url));
    if (detailedItems.length < items.length) {
        logger.warn(`Hanime1: skipped ${items.length - detailedItems.length} item(s) without a usable detail page`);
    }

    return {
        title: 'Hanime1 订阅内容',
        link: SUBSCRIPTIONS_URL,
        item: detailedItems,
    };
};

export const route: Route = {
    path: '/subscriptions/:limit?',
    name: '订阅内容',
    maintainers: ['frankcwl'],
    example: '/hanime1/subscriptions',
    categories: ['anime'],
    parameters: {
        limit: { description: '条目数量（1-20），默认 5', default: '5' },
    },
    features: {
        requireConfig: [{ name: 'HANIME1_COOKIE', description: '登录后的 cookie，需包含 cf_clearance、hanime1_session、remember_web_*' }],
        requirePuppeteer: false,
        antiCrawler: true,
        supportBT: false,
        supportPodcast: false,
        supportScihub: false,
    },
    handler,
};
