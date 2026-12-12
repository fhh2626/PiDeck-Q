import { expect, test } from "@playwright/test";

test("background session writes do not blank either displayed timeline", async ({ page }) => {
	await page.addInitScript(() => {
		const initialReads = new Set<string>();
		Object.defineProperty(window, "piDesktop", { value: { sessions: {
			readRecordMessagePage: (id: string) => {
				// Existing runtime rows win over this initial disk page. A later disk read
				// stays pending so a transient cache eviction is observable in the DOM.
				if (initialReads.has(id)) return new Promise(() => {});
				initialReads.add(id);
				return Promise.resolve({ messages: [], total: 0, nextBefore: null });
			},
		} } });
	});
	await page.goto("/tests/browser/timelineCacheRetention.html");
	const foreground = page.getByTestId("foreground");
	const secondary = page.getByTestId("secondary");
	const background = page.getByRole("button", { name: "Update background sessions" });
	const cache = page.locator("#cache-state");
	await expect(foreground.getByText("foreground answer", { exact: true })).toBeVisible();
	await expect(secondary.getByText("secondary answer", { exact: true })).toBeVisible();

	await background.click();
	await expect(foreground.getByText("foreground answer", { exact: true })).toBeVisible({ timeout: 1500 });
	await expect(secondary.getByText("secondary answer", { exact: true })).toBeVisible();
	await expect(page.locator(".history-loading, .timeline-content-enter")).toHaveCount(0);
	await expect(cache).toHaveText("8");

	await page.getByRole("button", { name: "Continue foreground answer" }).click();
	await expect(foreground.getByText("foreground answer continued", { exact: true })).toBeVisible();

	await page.getByRole("button", { name: "Close secondary pane" }).click();
	await expect(secondary).toHaveCount(0);
	await background.click();
	await expect(cache).toHaveAttribute("data-secondary", "false");
	await expect(cache).toHaveText("8");
	await expect(foreground.getByText("foreground answer continued", { exact: true })).toBeVisible();
});
