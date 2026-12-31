import { expect, test, type Page } from "@playwright/test";
import { openDocumentImport, previewImportButton } from "../helpers/knowledge";

const hint = (page: Page) => page.locator(".form-hint");

/** Capture each event synchronously. Its final defaultPrevented flag is
 * available after submission, even before the next timer runs. */
async function watchInvalid(page: Page) {
  return page.evaluateHandle(() => {
    const events: Event[] = [];
    const record = (event: Event) => events.push(event);
    window.addEventListener("invalid", record, true);
    return () => {
      window.removeEventListener("invalid", record, true);
      return events.map(event => event.defaultPrevented);
    };
  });
}

/**
 * A page can be on screen before React has hydrated it, and the listener is attached only
 * then. Until it is, a refused form is the browser's alone. Asks the same question a
 * refused form does: an invalid field reports whether the app took the event.
 */
async function formHintsReady(page: Page) {
  await expect.poll(() => page.evaluate(() => {
    const probe = document.createElement("input");
    probe.required = true;
    let taken = false;
    probe.addEventListener("invalid", event => { taken = event.defaultPrevented; });
    document.body.append(probe);
    probe.checkValidity();
    probe.remove();
    return taken;
  })).toBe(true);
  await expect(hint(page), "the probe leaves no hint behind").toHaveCount(0);
}

test("a refused form explains itself in the app's own style and language, at the field", async ({ page }) => {
  await page.goto("/knowledge");
  await openDocumentImport(page);
  const submit = previewImportButton(page);
  await expect(submit).toBeVisible();
  await formHintsReady(page);
  const invalid = await watchInvalid(page);
  await submit.click();
  const prevented = await invalid.evaluate(read => read());
  await invalid.dispose();

  await expect(hint(page)).toHaveText("请先选择文件");
  await expect(hint(page)).toHaveAttribute("role", "alert");
  expect(prevented).toEqual([true]);
  const field = page.getByLabel("选择知识文档");
  await expect(field).toBeFocused();
  await expect(field).toHaveAttribute("aria-invalid", "true");
  const box = (await hint(page).boundingBox())!;
  const trigger = (await page.locator("label[data-form-invalid]").boundingBox())!;
  expect(box.y, "it sits at the visible control, not the hidden input").toBeGreaterThanOrEqual(trigger.y + trigger.height);
  expect(box.y - (trigger.y + trigger.height)).toBeLessThan(16);
  await page.screenshot({ path: test.info().outputPath("file.png") });

  await field.setInputFiles({ name: "note.txt", mimeType: "text/plain", buffer: Buffer.from("hello") });
  await expect(hint(page)).toHaveCount(0);
  await expect(page.locator("[data-form-invalid]")).toHaveCount(0);
  await expect(field).not.toHaveAttribute("aria-invalid");
});

test("every kind of refusal gets its own sentence, only the first field speaks, and it leaves with the field", async ({ page }) => {
  await page.goto("/knowledge");
  await expect(page.getByRole("button", { name: "导入文档", exact: true })).toBeVisible();
  await formHintsReady(page);
  const refuse = async (attributes: Record<string, string>, value = "") => {
    await page.evaluate(({ attributes, value }) => {
      document.querySelector("#hint-form")?.remove();
      const form = document.createElement("form");
      form.id = "hint-form";
      form.style.cssText = "position:fixed;left:40px;top:40px;z-index:30";
      const input = document.createElement("input");
      for (const [name, content] of Object.entries(attributes)) input.setAttribute(name, content);
      input.id = "hint-field";
      input.value = value;
      const second = document.createElement("input");
      second.required = true;
      form.append(input, second);
      document.body.append(form);
      form.requestSubmit();
    }, { attributes, value });
  };
  await refuse({ required: "" });
  await expect(hint(page)).toHaveText("请填写此项");
  await refuse({ type: "url" }, "not a url");
  await expect(hint(page)).toContainText("完整的网址");
  await refuse({ type: "number", min: "2" }, "1");
  await expect(hint(page)).toHaveText("不能小于 2");
  await refuse({ type: "number", max: "5" }, "9");
  await expect(hint(page)).toHaveText("不能大于 5");
  await refuse({ pattern: "\\d+", title: "只能填写数字" }, "abc");
  await expect(hint(page)).toHaveText("只能填写数字");
  await expect(hint(page)).toHaveCount(1);

  const field = page.locator("#hint-field");
  await expect(field).toBeFocused();
  await field.fill("123");
  await expect(hint(page)).toHaveCount(0);

  await refuse({ required: "" });
  await expect(hint(page)).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(hint(page)).toHaveCount(0);

  await refuse({ required: "" });
  await expect(hint(page)).toBeVisible();
  await page.evaluate(() => document.querySelector("#hint-form")?.remove());
  await expect(hint(page), "it does not outlive the field").toHaveCount(0);

  await refuse({ required: "" });
  await expect(hint(page)).toBeVisible();
  await page.evaluate(() => { document.documentElement.classList.add("dark"); });
  await page.screenshot({ path: test.info().outputPath("dark.png") });
});
