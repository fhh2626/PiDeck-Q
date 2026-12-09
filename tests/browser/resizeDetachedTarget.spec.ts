import { expect, test } from "@playwright/test";

test("removing an overlay during pointer dispatch does not break panel resizing", async ({ page }) => {
	const errors: string[] = [];
	page.on("pageerror", (error) => errors.push(error.message));
	await page.goto("/tests/browser/resizeDetachedTarget.html");
	const separator = page.locator("#separator");
	await expect(separator).toBeVisible();
	const box = await separator.boundingBox();
	if (!box) throw new Error("Missing separator box");
	const x = box.x + box.width / 2;
	const y = box.y + box.height / 2;
	await page.locator("#transient-overlay").evaluate((overlay) => {
		document.addEventListener("pointermove", () => overlay.remove(), { capture: true, once: true });
	});
	await page.mouse.move(x, y);
	await expect(page.locator("#transient-overlay")).toHaveCount(0);
	expect(errors).toEqual([]);
	await expect(separator).toHaveAttribute("data-separator", "hover");
	const left = page.locator("[data-panel][id='left']");
	const before = await left.boundingBox();
	if (!before) throw new Error("Missing panel box");
	await page.mouse.down();
	await page.mouse.move(x + 60, y, { steps: 4 });
	await page.mouse.up();
	const after = await left.boundingBox();
	expect(after?.width).toBeGreaterThan(before.width + 30);
	expect(errors).toEqual([]);
});

test("styled shell sash commits only on release and composer sash is grabbable outside its line", async ({ page }) => {
	await page.goto("/tests/browser/resizeDetachedTarget.html");
	const shell = page.locator(".splitter-left");
	await expect(shell).toBeVisible();
	const box = await shell.boundingBox();
	if (!box) throw new Error("Missing shell sash");
	const x = box.x + box.width / 2;
	const y = box.y + box.height / 2;
	await page.mouse.move(x, y);
	await page.mouse.down();
	await page.mouse.move(x + 55, y, { steps: 4 });
	await expect(page.locator("#shell-width")).toHaveText("280");
	await page.mouse.up();
	await expect.poll(async () => Number(await page.locator("#shell-width").textContent())).toBeGreaterThan(310);

	const composerSash = page.locator(".v-splitter");
	await expect(composerSash).toHaveCSS("height", "1px");
	const sash = await composerSash.boundingBox();
	const composer = page.locator("#composer");
	const before = await composer.boundingBox();
	if (!sash || !before) throw new Error("Missing composer sash or panel");
	expect(sash.width).toBeCloseTo(before.width, 0);
	const middle = sash.x + sash.width / 2;
	const hitY = sash.y + 8; // Input-border offset in SessionView, below the 1px line.
	await page.mouse.move(middle, hitY);
	await page.mouse.down();
	await page.mouse.move(middle, hitY - 45, { steps: 4 });
	await page.mouse.up();
	await expect.poll(async () => (await composer.boundingBox())?.height).toBeGreaterThan(before.height + 25);
});
