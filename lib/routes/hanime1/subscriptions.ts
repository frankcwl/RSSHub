import { load } from 'cheerio';
import { Route } from '@/types';
import ofetch from '@/utils/ofetch';
import { config } from '@/config';
import got from '@/utils/got';
import logger from '@/utils/logger';
import cache from '@/utils/cache';
import ConfigNotFoundError from '@/errors/types/config-not-found';

const BASE_URL = 'https://hanime1.me';
const SESSION_CACHE_TTL = 6 * 60 * 60;
const MAX_RETRIES = 2;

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

export const route: Route = {
    path: '/subscriptions',
    name: '订阅内容',
    maintainers: ['frankcwl'],
    example: '/hanime1/subscriptions',
    categories: ['anime'],
    parameters: {
        limit: { description: '条目数量，默认 5', default: '5' },
    },
    features: {
        requireConfig: [
            { name: 'FLARESOLVERR_URL', description: 'FlareSolverr 服务地址' },
            { name: 'HANIME1_USERNAME', description: 'Hanime1 用户名' },
            { name: 'HANIME1_PASSWORD', description: 'Hanime1 密码' },
        ],
        requirePuppeteer: false,
        antiCrawler: true,
        supportBT: false,
        supportPodcast: false,
        supportScihub: false,
    },
    handler,
};

function flareSolverrRequest(cmd: string, params: Record<string, any> = {}) {
    return got.post({
        url: config.flaresolverrUrl,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ cmd, ...params }),
    });
}

function checkFlareSolverrResponse(response: any, context: string) {
    if (response.data?.status === 'error') {
        throw new Error(`FlareSolverr ${context} failed: ${response.data?.message || 'unknown error'}`);
    }
    return response.data;
}

async function destroySession(sessionId: string) {
    try {
        await flareSolverrRequest('sessions.destroy', { session: sessionId });
    } catch (error: any) {
        logger.warn(`Failed to destroy FlareSolverr session ${sessionId}: ${error.message}`);
    }
}

async function cloneSession(sourceSessionId: string): Promise<string> {
    const response = await flareSolverrRequest('sessions.clone', { session: sourceSessionId });
    const data = checkFlareSolverrResponse(response, 'session.clone');
    return data.session;
}

async function createAndLoginMasterSession(username: string, password: string): Promise<string> {
    const sessionResponse = await flareSolverrRequest('sessions.create');
    const sessionData = checkFlareSolverrResponse(sessionResponse, 'session.create');
    const sessionId = sessionData.session;

    try {
        const loginPageResponse = await flareSolverrRequest('request.get', {
            session: sessionId,
            url: BASE_URL + '/login',
        });
        const loginPageData = checkFlareSolverrResponse(loginPageResponse, 'login page fetch');
        const $ = load(loginPageData.solution.response);
        const csrfToken = $('meta[name="csrf-token"]').attr('content') || '';
        if (!csrfToken) {
            throw new Error('Failed to extract CSRF token from login page');
        }

        const loginPostResponse = await flareSolverrRequest('request.post', {
            session: sessionId,
            url: BASE_URL + '/login',
            postData: `_token=${encodeURIComponent(csrfToken)}&email=${encodeURIComponent(username)}&password=${encodeURIComponent(password)}`,
        });
        checkFlareSolverrResponse(loginPostResponse, 'login post');

        await cache.set('hanime1:sessionId', sessionId, SESSION_CACHE_TTL);
        return sessionId;
    } catch (error) {
        await destroySession(sessionId);
        throw error;
    }
}

async function getOrCreateMasterSession(username: string, password: string): Promise<string> {
    for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
        // eslint-disable-next-line no-await-in-loop
        const cached = await cache.get('hanime1:sessionId');
        if (cached) {
            return cached;
        }
        try {
            // eslint-disable-next-line no-await-in-loop
            return await createAndLoginMasterSession(username, password);
        } catch (error: any) {
            logger.warn(`Failed to create master session (attempt ${attempt + 1}): ${error.message}`);
        }
    }
    throw new Error('Failed to create master session after retries');
}

async function fetchPage(sessionId: string, url: string): Promise<string> {
    const response = await flareSolverrRequest('request.get', {
        session: sessionId,
        url,
    });
    const data = checkFlareSolverrResponse(response, `fetch ${url}`);
    return data.solution.response;
}

function fetchDetail(masterSessionId: string, item: VideoItem): Promise<DetailedVideoItem> {
    const link = item.link;
    if (!link) {
        return { ...item, description: item.description };
    }

    return cache.tryGet(`hanime1:detail:${link}`, async () => {
        const cloneId = await cloneSession(masterSessionId);
        try {
            const html = await fetchPage(cloneId, link);
            const $ = load(html);
            const video = $.root().find('video');
            const largeImageSrc = video.attr('poster');
            const source = video.find('source[size="1080"]');
            const videoLink = source.attr('src');
            const contentType = source.attr('type');
            const videoDescription = $.root().find('div.video-caption-text').text();

            if (videoLink) {
                const videoResponse = await ofetch.raw(videoLink, {
                    method: 'HEAD',
                    headers: { referer: BASE_URL, 'user-agent': config.trueUA },
                });
                const contentLength = Number.parseInt(String(videoResponse.headers.get('content-length')), 10);
                return {
                    title: item.title,
                    link,
                    author: item.author,
                    description: (largeImageSrc ? `<img src="${largeImageSrc}">` : '') + videoDescription,
                    enclosure_url: videoLink,
                    enclosure_length: Number.isNaN(contentLength) ? undefined : contentLength,
                    enclosure_type: contentType,
                };
            }
            return {
                title: item.title,
                link,
                author: item.author,
                description: item.description,
            };
        } finally {
            await destroySession(cloneId);
        }
    });
}

async function handler(ctx) {
    const username = config.hanime1.username;
    const password = config.hanime1.password;
    const limit = Math.min(Number.parseInt(ctx.req.param('limit') || '5') || 5, 20);

    if (!username || !password) {
        throw new ConfigNotFoundError('Missing Hanime1 username and password.');
    }
    if (!config.flaresolverrUrl) {
        throw new ConfigNotFoundError('Missing FlareSolverr URL.');
    }

    const masterSessionId = await getOrCreateMasterSession(username, password);

    let subscriptionsHtml: string;
    try {
        subscriptionsHtml = await fetchPage(masterSessionId, BASE_URL + '/subscriptions');
    } catch (error: any) {
        logger.warn(`Master session expired, recreating: ${error.message}`);
        await destroySession(masterSessionId);
        await cache.set('hanime1:sessionId', '', 0);
        const newMaster = await getOrCreateMasterSession(username, password);
        subscriptionsHtml = await fetchPage(newMaster, BASE_URL + '/subscriptions');
    }

    const $ = load(subscriptionsHtml);

    const items = $('.video-item-container')
        .toArray()
        .slice(0, limit)
        .map((item) => {
            const element = $(item);
            const title = element.find('.title').text().trim();
            const subtitle = element.find('.subtitle a').text().trim();
            const author = subtitle.split('•')[0]?.trim() || '';
            let link = element.find('.video-link').attr('href');
            const imageSrc = element.find('.main-thumb').attr('src');

            if (link && !link.startsWith('http')) {
                link = BASE_URL + link;
            }

            return {
                title,
                link,
                author,
                description: imageSrc ? `<img src="${imageSrc}">` : '',
            };
        });

    const detailedItems = await Promise.all(
        items.map((item) =>
            fetchDetail(masterSessionId, item).catch((error: any) => {
                logger.warn(`Failed to fetch detail for ${item.link}: ${error.message}`);
                return { title: item.title, link: item.link, author: item.author, description: item.description } as DetailedVideoItem;
            })
        )
    );

    return {
        title: 'Hanime1 订阅内容',
        link: BASE_URL + '/subscriptions',
        item: detailedItems,
    };
}
