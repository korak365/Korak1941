// Apify SDK - toolkit for building Apify Actors (https://docs.apify.com/sdk/js/)
import { Actor } from 'apify';
import { CheerioCrawler, Dataset } from 'crawlee';

// Initialize Actor runtime
await Actor.init();

// Read input defined in .actor/input_schema.json
const {
  startUrls = ['https://careers.google.com/jobs/results/', 'https://boards.greenhouse.io'],
  techKeywords = ['python','javascript','react','node','java','aws','docker','kubernetes','golang','typescript'],
  minMatches = 1,
  maxRequestsPerCrawl = 200,
  followInternalOnly = true
} = (await Actor.getInput()) ?? {};

// Normalize keywords to lower-case and build regex
const keywords = Array.from(new Set((techKeywords || []).map(k => k.toLowerCase().trim()))).filter(Boolean);
const keywordRegex = new RegExp(`\\b(${keywords.map(k => k.replace(/[.*+?^${}()|[\\]\\\\]/g, '\\$&')).join('|')})\\b`, 'ig');

// Proxy configuration (recommended for production)
const proxyConfiguration = await Actor.createProxyConfiguration();

const crawler = new CheerioCrawler({
  proxyConfiguration,
  maxRequestsPerCrawl,
  async requestHandler({ enqueueLinks, request, $, log }) {
    log.info('Processing', { url: request.loadedUrl });

    // Enqueue internal links by default; followInternalOnly reduces scope
    try {
      await enqueueLinks({
        globs: ['**/jobs/**', '**/careers/**', '**/job/**', '**/positions/**', '**/jobs/*', '**/boards.greenhouse.io/**'],
        transformRequestFunction: (req) => {
          if (followInternalOnly) {
            try {
              const seedHost = new URL(request.userData?.seedUrl ?? request.loadedUrl).hostname;
              const reqHost = new URL(req.url).hostname;
              if (seedHost !== reqHost && !req.url.includes('boards.greenhouse.io')) {
                return null;
              }
            } catch (e) { /* ignore parsing errors */ }
          }
          return req;
        },
      });
    } catch (err) {
      log.warning('enqueueLinks failed', { error: err.message });
    }

    // Extract job title, company and description text
    const jobTitle = $('h1.job-title, h1, .job-title, .posting-headline, .title').first().text().trim() || null;
    // company heuristics
    const company = $('meta[property="og:site_name"]').attr('content') ||
      $('meta[name="application-name"]').attr('content') ||
      $('.company-name, .employer, .posting-company, .company').first().text().trim() ||
      null;

    // Collect significant text from page: description, requirements, responsibilities
    let descriptionText = '';
    // Common selectors for job descriptions
    $('div.job-description, div#job-description, .description, .job-desc, .posting-content, .content').each((i, el) => {
      descriptionText += ' ' + $(el).text();
    });
    // fallback: gather paragraphs
    if (!descriptionText) {
      descriptionText = $('body').text().slice(0, 30000);
    }
    descriptionText = (descriptionText || '').replace(/\s+/g, ' ').trim();

    // Find distinct keyword matches
    const found = new Set();
    let match;
    while ((match = keywordRegex.exec(descriptionText)) !== null) {
      found.add(match[1].toLowerCase());
    }

    const detectedTechs = Array.from(found);
    // If not enough matches, skip saving unless title hints the tech
    const titleMatches = [];
    if (jobTitle) {
      let m;
      while ((m = keywordRegex.exec(jobTitle)) !== null) titleMatches.push(m[1].toLowerCase());
    }
    const minimumMet = detectedTechs.length >= minMatches || titleMatches.length > 0;

    if (minimumMet) {
      const record = {
        company: company || (new URL(request.loadedUrl).hostname.replace('www.', '')),
        jobTitle: jobTitle || null,
        url: request.loadedUrl,
        detectedTechs,
        snippet: descriptionText.slice(0, 1000),
        fetchedAt: new Date().toISOString()
      };
      log.info('Saving job', { jobTitle: record.jobTitle, company: record.company, detectedTechs: record.detectedTechs });
      await Dataset.pushData(record);
    } else {
      log.debug('No sufficient tech keywords found, skipping', { url: request.loadedUrl });
    }
  },
  failedRequestHandler: async ({ request, error, log }) => {
    log.warning('Request failed', { url: request.url, error: error.message });
  }
});

// Run the crawler with seed URLs. We attach seedUrl into userData to help followInternalOnly logic.
for (const url of startUrls) {
  await crawler.addRequests([{ url, userData: { seedUrl: url } }]);
}
await crawler.run();
await Actor.exit();