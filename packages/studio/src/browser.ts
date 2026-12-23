import { chromium, type Browser, type Page } from 'playwright-core';
import { exportPageHtml, renderFrame, type FrameArgs, type FrameResult } from '@md/creative-library';

/**
 * Headless Chromium that draws designs with the audited renderer. One browser per worker process; one isolated
 * context per job. The page is offline: it is built from inline assets and every network request is aborted, so a
 * design cannot make the worker fetch anything (no SSRF through templates or text).
 */
export class FrameRenderer {
  private constructor(private readonly browser: Browser) {}

  static async launch(executablePath?: string, noSandbox = false): Promise<FrameRenderer> {
    const browser = await chromium.launch({
      ...(executablePath ? { executablePath } : {}),
      args: noSandbox ? ['--no-sandbox'] : [],
    });
    return new FrameRenderer(browser);
  }

  async close(): Promise<void> {
    await this.browser.close();
  }

  private async page(width: number, height: number): Promise<{ page: Page; done: () => Promise<void> }> {
    const ctx = await this.browser.newContext({
      viewport: { width: Math.max(64, Math.ceil(width)), height: Math.max(64, Math.ceil(height)) },
      deviceScaleFactor: 1,
      offline: true,
      javaScriptEnabled: true,
      serviceWorkers: 'block',
    });
    await ctx.route('**/*', (r) => r.abort());
    const page = await ctx.newPage();
    await page.setContent(exportPageHtml(), { waitUntil: 'load' });
    return { page, done: () => ctx.close() };
  }

  private static call(a: FrameArgs, hostExpr: string): string {
    // The renderer function is self-contained (see creative-library/src/frame.ts); arguments travel as JSON.
    return `(${renderFrame.toString()})(${hostExpr}, ${JSON.stringify(a)})`;
  }

  /** Renders frames to PNG at their native size and returns the Brand Check audit of each. */
  async png(frames: FrameArgs[]): Promise<{ png: Buffer; result: FrameResult }[]> {
    const f0 = frames[0]!;
    const fr = f0.format.frames[f0.frame];
    const { page, done } = await this.page(fr?.W ?? f0.format.W, fr?.H ?? f0.format.H);
    try {
      const out: { png: Buffer; result: FrameResult }[] = [];
      for (const a of frames) {
        const result = (await page.evaluate(
          FrameRenderer.call(a, `document.getElementById('host')`),
        )) as FrameResult;
        await page.evaluate('document.fonts.ready.then(() => true)');
        const png = await page.locator('#host > .cv').screenshot({ type: 'png', animations: 'disabled' });
        out.push({ png, result });
      }
      return out;
    } finally {
      await done();
    }
  }

  /**
   * Brand Check only (no pixels): draws each frame and returns its audit. Used by the in-app re-run of the library
   * audit and by "Check all sizes" in the editor. Frames run in batches inside one page.
   */
  async audit(frames: FrameArgs[], batch = 48): Promise<FrameResult[]> {
    const { page, done } = await this.page(2000, 2000);
    try {
      await page.evaluate(
        `Promise.all(['400','500','600','700'].map(w => document.fonts.load(w + ' 20px "IBM Plex Sans"')).concat(['400','500','600'].map(w => document.fonts.load(w + ' 20px "IBM Plex Mono"'))))`,
      );
      const out: FrameResult[] = [];
      for (let i = 0; i < frames.length; i += batch) {
        const part = JSON.stringify(frames.slice(i, i + batch));
        out.push(
          ...((await page.evaluate(
            `(() => { const f = ${renderFrame.toString()}; const h = document.getElementById('host'); return ${part}.map((a) => f(h, a)); })()`,
          )) as FrameResult[]),
        );
      }
      return out;
    } finally {
      await done();
    }
  }

  /** Vector PDF, one page per frame (print and document formats). Text stays text. */
  async pdf(frames: FrameArgs[]): Promise<{ pdf: Buffer; results: FrameResult[] }> {
    const f0 = frames[0]!;
    const W = f0.format.W;
    const H = f0.format.H;
    const { page, done } = await this.page(W, H);
    try {
      const results: FrameResult[] = [];
      await page.evaluate(`document.getElementById('host').remove()`);
      for (const a of frames) {
        const host = `(() => { const d = document.createElement('div'); d.style.cssText = 'break-after:page;width:${W}px;height:${H}px;overflow:hidden'; document.body.appendChild(d); return d; })()`;
        results.push((await page.evaluate(FrameRenderer.call(a, host))) as FrameResult);
      }
      await page.evaluate('document.fonts.ready.then(() => true)');
      const pdf = await page.pdf({
        width: `${W}px`,
        height: `${H}px`,
        printBackground: true,
        margin: { top: '0', right: '0', bottom: '0', left: '0' },
      });
      return { pdf, results };
    } finally {
      await done();
    }
  }

  /**
   * A4 PDF from a self-contained HTML document (Analytics reports). Same offline page: scripts off and every request
   * aborted, so report text cannot make the worker fetch anything.
   */
  async documentPdf(html: string): Promise<Buffer> {
    const ctx = await this.browser.newContext({
      offline: true,
      javaScriptEnabled: false,
      serviceWorkers: 'block',
    });
    try {
      await ctx.route('**/*', (r) => r.abort());
      const page = await ctx.newPage();
      await page.setContent(html, { waitUntil: 'load' });
      return await page.pdf({
        format: 'A4',
        printBackground: true,
        margin: { top: '14mm', right: '12mm', bottom: '14mm', left: '12mm' },
      });
    } finally {
      await ctx.close();
    }
  }
}
