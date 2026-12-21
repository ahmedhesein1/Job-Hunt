/* global window, document, DOMParser */
/**
 * Runs in an Indeed results page open in the owner's own browser (Claude in Chrome
 * `javascript_tool`). Returns the page's job cards for scripts/indeed-push.ts, as an object
 * rather than one JSON string because the tool cuts any single string at 1,000 characters.
 * Only reads the data the page already rendered; it requests nothing. Job keys and
 * tracking links are left out: the job is identified by company, title and post time.
 * The snippet is reduced to plain text, since the pipeline only matches on text.
 */
(() => {
  const text = (html) =>
    html ? new DOMParser().parseFromString(html, 'text/html').body.textContent.replace(/\s+/g, ' ').trim() : undefined;
  const model = window.mosaic?.providerData?.['mosaic-provider-jobcards']?.metaData?.mosaicProviderJobCardsModel;
  if (!model || !Array.isArray(model.results)) {
    return { status: 'no-results', pageTitle: document.title };
  }
  const cards = model.results.map((r) => ({
    title: r.title,
    company: r.company,
    location: r.formattedLocation,
    city: r.jobLocationCity,
    country: r.country,
    remote: r.remoteLocation,
    snippet: text(r.snippet),
    publishedAtMs: r.pubDate,
    createdAtMs: r.createDate,
    salary: r.salarySnippet?.text || undefined,
    jobTypes: r.jobTypes,
    easyApply: r.indeedApplyEnabled,
    sponsored: r.sponsored,
    expired: r.expired,
  }));
  return { status: 'ok', query: model.what, where: model.where, page: model.pageNumber, capturedAtMs: Date.now(), cards };
})();
