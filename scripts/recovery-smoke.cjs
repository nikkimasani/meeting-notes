// Run against npm run preview on port 4173 with Playwright and Chromium installed. All API responses are simulated.
const { chromium } = require("playwright"),
  assert = require("node:assert/strict");
(async () => {
  const b = await chromium.launch({
    executablePath: process.env.CHROMIUM_PATH,
    args: ["--no-sandbox", "--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream"],
  });
  const p = await b.newPage({ viewport: { width: 390, height: 844 } });
  p.setDefaultTimeout(12000);
  p.on("pageerror", (e) => console.log("ERROR", e.message));
  p.on("console", (m) => {
    if (m.type() === "error") console.log("err", m.text().slice(0, 300));
  });
  let polls = 0,
    requests = 0;
  await p.route("**/api/**", async (r) => {
    let url = r.request().url();
    if (url.includes("/transcribe") && ++requests === 1)
      return r.fulfill({ status: 503, json: { error: "Simulated temporary interruption" } });
    await r.fulfill({
      json: url.includes("/jobs?")
        ? {
            results:
              ++polls > 1
                ? [{ idx: 0, segments: [{ speaker: "S1", start: 0, end: 1, text: "Recovered remote transcript" }] }]
                : [],
            failed: [],
          }
        : url.includes("/transcribe")
          ? { text: "Microphone transcript" }
          : { summary: "Test summary" },
    });
  });
  try {
    await p.goto("http://127.0.0.1:4173/");
    await p.getByText("Find recordings").waitFor();
    await p.evaluate(async () => {
      localStorage.setItem("sd-consent-remember", "1");
      let d = await new Promise((ok) => {
        let r = indexedDB.open("said-and-done-v2");
        r.onsuccess = () => ok(r.result);
      });
      const write = (name, rows) =>
        new Promise((ok, bad) => {
          let t = d.transaction(name, "readwrite");
          t.oncomplete = ok;
          t.onabort = bad;
          for (let row of rows) t.objectStore(name).put(row);
        });
      for (let i = 0; i < 180; i += 10)
        await write(
          "pcm",
          Array.from({ length: 10 }, (_, k) => ({ meetingId: "lost123", index: i + k, data: new ArrayBuffer(960000) })),
        );
      await write("meetings", [
        {
          id: "remote123",
          title: "Remote meeting",
          remoteJob: { id: "mock123", sealed: true },
          status: "processing",
          createdAt: new Date().toISOString(),
          duration: 30,
          hasPcm: true,
          segments: [],
          speakers: {},
          tags: [],
          audioFiles: [],
          peaks: [],
          chat: [],
          userNotes: "",
          source: "import",
        },
      ]);
      await write("pieces", [
        { meetingId: "remote123", index: 0, state: "remote", start: 0, duration: 30, attempts: 0 },
      ]);
      await write("pcm", [{ meetingId: "remote123", index: 0, data: new ArrayBuffer(960000) }]);
      localStorage.setItem(
        "meeting-notes-v1",
        JSON.stringify([{ id: "old", title: "Old notes", transcript: "Saved text", date: new Date().toISOString() }]),
      );
      d.close();
    });
    await p.reload();
    await p.getByText("Find recordings").click();
    await p.getByText("Recovered audio", { exact: false }).first().click();
    await p.getByRole("button", { name: "Play", exact: true }).click();
    await p.getByRole("button", { name: "Pause", exact: true }).waitFor();
    console.log("90 min audio playing");
    await p.getByRole("button", { name: "Pause", exact: true }).click();
    await p.getByRole("button", { name: "More", exact: true }).click();
    await p.getByText("Transcribe saved audio").click();
    await p.getByText("Test summary", { exact: true }).first().waitFor({ timeout: 90000 });
    console.log("90 min transcription calls", requests);
    assert.equal(requests, 181);
    await p.goto("http://127.0.0.1:4173/#/");
    await p.getByText("Test summary").nth(1).waitFor();
    assert.ok(polls >= 2);
    await p.getByText("Find recordings").click();
    await p.getByText("No additional recordings", { exact: false }).waitFor();
    assert.equal(await p.getByText("Old notes").count(), 1);
    console.log("legacy, polling and repeat scan passed", polls);
    await p.goto("http://127.0.0.1:4173/#/record");
    await p.getByText("Start recording", { exact: true }).click();
    await p.locator(".ctl-stop").waitFor();
    await p.waitForTimeout(18000);
    await p.locator(".ctl-stop").click();
    await p.getByRole("button", { name: "Play", exact: true }).waitFor();
    await p.getByText("Microphone transcript", { exact: false }).first().waitFor();
    console.log("mic stop and transcription passed");
  } catch (e) {
    console.log(e.message, (await p.locator("body").innerText()).slice(0, 700));
    process.exitCode = 1;
  } finally {
    await b.close();
  }
})();
