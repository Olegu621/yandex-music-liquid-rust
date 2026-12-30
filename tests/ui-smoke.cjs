// No external requests, user account, audio or saved browser profile.
const {chromium} = require("playwright-core");
const assert = require("node:assert/strict");
const path = require("node:path");
const ui = path.resolve(__dirname, "../ui");
const tracks = Array.from({length:2000}, (_,i) => ({
  id: String(i), title: "Трек " + (i+1), artists: [{id:"1",name:"Спектр"}],
  durationMs:201000, coverUri:"avatars.yandex.net/get-music-content/test/" + i + "/%%",
}));
const home = {chartTracks:tracks, vibeTracks:tracks.slice(0,4),
  newReleases:tracks.slice(0,7), personalPlaylists:[]};
const assets = new Set(["index.html","styles.css","app.js","effects.js","device-login.js",
  "shader.js","glass/pill.png","glass/round.png","glass/panel.png"]);
const art = {contentType:"image/svg+xml",
  body:'<svg xmlns="http://www.w3.org/2000/svg" width="60" height="60"><rect width="60" height="60" fill="#0875B9"/></svg>'};

async function run(browser) {
  const page = await browser.newPage({viewport:{width:390,height:844},isMobile:true,hasTouch:true});
  page.setDefaultTimeout(6000);
  const errors = [];
  const local = "http://127.0.0.1:18473/test/";
  const el = selector => page.locator(selector);
  const wait = ms => page.waitForTimeout(ms);
  page.on("pageerror", e => errors.push(e.message));
  await page.routeWebSocket("**/*", () => {});
  await page.route("**/*", route => {
    const url = new URL(route.request().url());
    const name = url.pathname.slice(6) || "index.html";
    if (url.hostname === "avatars.yandex.net" && route.request().resourceType() === "image") {
      if (url.pathname.endsWith("/10/200x200")) return route.abort();
      return route.fulfill(art);
    }
    if (!url.href.startsWith(local)) {
      errors.push("Unexpected request to " + url.hostname);
      return route.abort();
    }
    if (assets.has(name)) return route.fulfill({path:path.join(ui,name)});
    if (name.startsWith("cover/")) return route.fulfill(art);
    if (name === "api/bootstrap") return route.fulfill({json:{
      account:{authenticated:false},cachedHome:home,settings:{graphicsMode:"max"},
      playbackState:{queue:tracks.slice(0,250),queueIndex:189},
    }});
    return route.fulfill({json:name === "api/home" ? home : {}});
  });

  await page.goto(local,{waitUntil:"domcontentloaded"});
  await el("#mini-player").waitFor();
  await page.waitForFunction(() => document.getElementById("fp-cover-img").naturalWidth > 0);
  assert.match(await el("#fp-cover-img").getAttribute("src"), /^https:\/\/avatars\.yandex\.net\/.*\/189\/1000x1000$/);
  await page.waitForFunction(() => document.querySelector('#chart-list [data-idx="10"] img')?.src.includes("/cover/600x600/"));
  assert.ok((await el("#releases-row img").first().getAttribute("src")).startsWith(local + "cover/"));
  for (const y of [73000, 2700, 100000, 900, 1e7]) {
    await el("#main-scroll").evaluate((n,to) => { n.scrollTop = to; },y);
  }
  await el('#chart-list [data-idx="1999"]').first().waitFor();
  assert.ok(await el("#chart-list .track-row").count() < 200);
  console.log("OK · track CDN, local fallback, bounded DOM and end of 2,000-row list");

  await el("#mini-player").click();
  await wait(520);
  const speed = el("#btn-fp-speed");
  const isOn = name => el("[data-fx="+name+"]").getAttribute("aria-pressed");
  const rate = () => el("#web-audio").evaluate(audio => audio.playbackRate);
  const session = await page.context().newCDPSession(page);
  const touch = (type,x,y) => session.send("Input.dispatchTouchEvent",{
    type,touchPoints:x === undefined ? [] : [{x,y}],
  });
  const point = async (type,selector) => {
    const r = await el(selector).boundingBox();
    await touch(type,r.x+r.width/2,r.y+r.height/2);
  };
  const hold = async selector => {
    await point("touchStart",selector);
    await el("#fx-panel[aria-hidden=false]").waitFor();
  };
  const hover = async name => {
    await point("touchMove","[data-fx="+name+"]");
    await el("[data-fx="+name+"].hovered").waitFor();
  };
  await touch("touchStart",150,240);
  await touch("touchMove",187,240);
  await wait(60);
  assert.match(await el("#fp-cover-box").evaluate(n=>n.style.transform),/translate/);
  await touch("touchCancel");
  await page.waitForFunction(()=>!document.getElementById("fp-cover-box").style.transform);

  await hold("#btn-fp-speed");
  await hover("room");
  await hover("bass");
  await touch("touchEnd");
  assert.equal(await isOn("bass"), "true");
  assert.equal(await isOn("room"), "false");
  assert.equal(await el("#fx-panel").getAttribute("aria-hidden"), "true");
  await wait(220);
  await hold("#fx-open");
  await hover("night");
  await el("#fx-adjust").waitFor();
  await touch("touchMove",265,762);
  await page.waitForFunction(()=>+document.getElementById("fx-range").value > 125);
  const target = Number(await el("#fx-range").inputValue());
  await touch("touchEnd");
  assert.equal(await rate(), target/100);
  await wait(220);
  await hold("#btn-fp-speed");
  await hover("slow");
  await el("#fx-adjust").waitFor();
  await touch("touchMove",190,760);
  await touch("touchCancel");
  assert.equal(await rate(), target/100);
  await wait(220);
  await hold("#btn-fp-speed");
  await hover("room");
  await touch("touchMove",180,250);
  await touch("touchEnd");
  assert.equal(await isOn("room"), "false");
  console.log("OK · spring, hold, slide, release, cancellation, outside release");

  await wait(220);
  const b = await speed.boundingBox();
  await page.mouse.move(b.x+25,b.y+15);
  await page.mouse.down();
  await page.mouse.move(b.x+132,b.y+15,{steps:10});
  await page.mouse.up();
  await el("#fx-panel[aria-hidden=false]").waitFor();
  assert.equal(await rate(), target/100);
  await el("[data-fx=slow]").tap();
  assert.equal(await isOn("night"),"false");
  assert.equal(await rate(), .8);
  await el("#fx-reset").click();
  assert.equal(await rate(),1);
  assert.equal(await el("[data-fx][aria-pressed=true]").count(),0);
  await el("#fx-close").tap();
  await wait(240);
  await speed.tap();
  assert.equal(await rate(),1.25);
  await el("#btn-fp-queue").click();
  await el("#queue-list .playing").waitFor();
  assert.equal(await el("#queue-list .playing").getAttribute("data-idx"),"189");
  await el("#btn-fp-queue").click();
  await el("#fx-open").tap();
  await el("#fx-panel[aria-hidden=false]").waitFor();
  await page.evaluate(()=>window.LiquidOptics.setGraphicsMode("eco"));
  for (const [width,height] of [[320,640],[720,340]]) {
    await page.setViewportSize({width,height});
    await wait(250);
    const panel = await el("#fx-panel").boundingBox();
    assert.ok(panel.x >= 0 && panel.y >= 0 && panel.x+panel.width <= width && panel.y+panel.height <= height);
    assert.equal(await el(".fp-controls").evaluate(n=>getComputedStyle(n).filter),"none");
  }
  assert.deepEqual(errors,[]);
  console.log("OK · rate reset, queue index 189, Eco, narrow and landscape layout");
}

(async () => {
  const chrome = process.env.CHROME_PATH ? {executablePath:process.env.CHROME_PATH} : {channel:"chrome"};
  const browser = await chromium.launch({...chrome,headless:true,args:["--disable-gpu"]});
  try { await run(browser); } finally { await browser.close(); }
})().catch(err=>{console.error(err);process.exitCode=1;});
