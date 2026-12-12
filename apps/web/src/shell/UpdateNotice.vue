<script setup lang="ts">
// The notice that a newer version of the app exists (Motus's UpdateNotice, the standard for these apps, C-77), from the
// app's own checks (core/appUpdate.ts: when the app opens and then as often as Settings → App & updates says). Motus's
// words and order: "Update available: 0.3.6", under it "Installed version 0.3.5", "Downloading 42%" with the bar, or
// "Downloaded, ready to install"; View opens App & updates; Download update starts the download here, then Install 0.3.6;
// the × closes it for this version until the app is opened again (a newer one shows it at once). With "Download updates automatically" on, the download has
// usually started by the time it shows, so it shows the progress instead of a button. Only in the desktop and Android
// apps: the web app updates itself (the rail's Update button says when a new version waits). It never takes focus, so
// nothing typed is interrupted (C-31). On a computer it floats at the bottom corner; on a phone it sits in the dock above
// the tabs, and the page's end moves up by its height (--upnh, measured).
import { computed, onBeforeUnmount, ref, watch } from "vue";
import { upd, notice, noticeShown, closeNotice, download, install } from "../core/appUpdate";
import { pctOf } from "../core/releases";
import { tMsg } from "../core/msg";
import { t } from "../core/i18n";
import { page, openUpdates } from "./nav";
import Icon from "../components/Icon.vue";

const shown = computed(() => noticeShown({ latest: upd.latest, closedFor: notice.closedFor, onSettings: page.value === "settings" }));
const title = computed(() => t("upd.title", { v: upd.latest }));
// a failed download or install says why; a failed later check doesn't matter here (the version found still waits)
const sub = computed(() => (upd.downloading ? tMsg(upd.status) : upd.error && upd.errorFrom !== "check" ? tMsg(upd.error)
  : upd.ready ? t("upd.readySub") : upd.current ? t("upd.have", { v: upd.current }) : ""));
const pct = computed(() => (upd.progress != null ? pctOf(upd.progress) : null));
// the system notification's click (desktop): the window comes back and this opens Settings → App & updates
(globalThis as { calcUpdate?: { onOpen?: (cb: () => void) => void } }).calcUpdate?.onOpen?.(openUpdates);
const openPage = () => { if (upd.page) window.open(upd.page, "_blank", "noopener"); };

const el = ref<HTMLElement | null>(null);
const root = document.documentElement;
const ro = typeof ResizeObserver === "undefined" ? null
  : new ResizeObserver(([e]) => { if (e) root.style.setProperty("--upnh", `${Math.ceil(e.borderBoxSize?.[0]?.blockSize ?? e.contentRect.height)}px`); });
watch(el, (n, o) => {
  if (o) ro?.unobserve(o);
  if (n) ro?.observe(n); else root.style.removeProperty("--upnh");
});
onBeforeUnmount(() => { ro?.disconnect(); root.style.removeProperty("--upnh"); });
</script>

<template>
  <!-- always there, so screen readers announce the title when the notice shows -->
  <span class="upn-live" role="status">{{ shown ? title : "" }}</span>
  <Transition name="upn">
    <div v-if="shown" ref="el" class="upn">
      <span class="upn-ic"><Icon name="download" :size="15" /></span>
      <div class="upn-txt">
        <b>{{ title }}</b>
        <div v-if="sub" class="s">{{ sub }}</div>
        <div v-if="upd.downloading" class="upn-bar" role="progressbar" :aria-label="title" aria-valuemin="0" aria-valuemax="100" :aria-valuenow="pct ?? undefined"><i :class="{ busy: pct == null }" :style="pct != null ? { width: pct + '%' } : undefined"></i></div>
      </div>
      <div class="upn-acts">
        <button type="button" class="btn s tonal" @click="openUpdates">{{ t("upd.view") }}</button>
        <template v-if="!upd.downloading && !upd.checking">
          <button v-if="upd.mode === 'link'" type="button" class="btn s" @click="openPage">{{ t("set.releasePage") }}</button>
          <button v-else-if="upd.ready" type="button" class="btn s" :disabled="upd.installing" @click="install()">{{ t("set.install", { v: upd.latest }) }}</button>
          <button v-else type="button" class="btn s" @click="download(true)">{{ t("set.download") }}</button>
        </template>
      </div>
      <button type="button" class="ib sm plain upn-x" :aria-label="t('c.close')" :title="t('c.close')" @click="closeNotice"><Icon name="close" :size="16" /></button>
    </div>
  </Transition>
</template>

<style>
/* Motus's notice: the main colour's tint, an icon tile, the bold title and the buttons on the right */
.upn {
  display: grid; grid-template-columns: auto minmax(0, 1fr) auto auto; grid-template-areas: "ic txt acts x";
  align-items: center; column-gap: var(--cpx); row-gap: var(--lpy); padding: var(--lpy);
  border-radius: 18px; background: var(--accc); color: var(--onc); font-size: 13px;
}
.upn-ic { grid-area: ic; width: 36px; height: 36px; border-radius: 11px; display: grid; place-items: center; background: color-mix(in srgb, var(--onc) 14%, transparent); }
.upn-txt { grid-area: txt; min-width: 0; }
.upn-txt b { display: block; font-weight: 600; font-size: 13.5px; overflow-wrap: anywhere; }
.upn-txt .s { font-size: 12px; opacity: .75; margin-top: 2px; overflow-wrap: anywhere; }
.upn-bar { height: 5px; margin-top: var(--lpy); border-radius: 3px; background: color-mix(in srgb, var(--onc) 16%, transparent); overflow: hidden; }
.upn-bar i { display: block; height: 100%; background: var(--onc); border-radius: inherit; transition: width .25s; }
.upn-bar i.busy { width: 30%; animation: pslide 1.2s ease-in-out infinite; }
.upn-acts { grid-area: acts; display: flex; gap: 8px; }
/* View: tonal on the tint, so only the main button is filled */
.upn .btn.tonal { background: color-mix(in srgb, var(--onc) 12%, transparent); color: var(--onc); border-color: transparent; }
.upn-x { grid-area: x; color: inherit; }
.upn .ib.plain:hover { background: color-mix(in srgb, var(--onc) 10%, transparent); }
.upn-live { position: absolute; width: 1px; height: 1px; margin: -1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
.upn-enter-active, .upn-leave-active { transition: opacity var(--dur-2) var(--ease), transform var(--dur-3) var(--ease); }
.upn-enter-from, .upn-leave-to { opacity: 0; transform: translateY(12px); }
@media (prefers-reduced-motion: reduce) { .upn-bar i { transition: none; } .upn-bar i.busy { animation: none; width: 100%; opacity: .5; } }

/* computer: floats in the bottom corner, clear of the calculator in the middle; the short messages keep above it */
/* sized to its content from 360px up, as Motus's, so the title and the buttons keep to one line */
html:not(.phone) .upn { position: fixed; inset-inline-end: 20px; bottom: calc(20px + var(--sb)); z-index: 390; width: max-content; min-width: min(360px, calc(100vw - 40px)); max-width: min(640px, calc(100vw - 40px)); box-shadow: var(--shadow-pop); }
/* the page ends above the notice, so the last lines of a long page are never under it */
html:not(.phone):has(.upn) main { padding-bottom: calc(90px + var(--sb) + var(--upnh, 0px)); }
html.dframe:not(.phone):has(.upn) main { padding-bottom: calc(90px - var(--tb) + var(--sb) + var(--upnh, 0px)); }
html:not(.phone):has(.upn) .tst { bottom: calc(32px + var(--sb) + var(--upnh, 0px)); }
/* phone: in the dock above the tabs, buttons on their own line under the text so the title keeps the width; the dock's
   room (--pdock) grows by its height, so the page and the calculator keep clear of it */
html.phone .upn { margin: 8px 10px 0; grid-template-columns: auto minmax(0, 1fr) auto; grid-template-areas: "ic txt x" ". acts acts"; }
html.phone:has(.dock .upn) { --pdock: calc(24px + var(--upnh, 0px)); }
html.phone:has(.dock .upn) .tst { bottom: calc(var(--tabh) + 76px + var(--sb) + var(--upnh, 0px)); }
</style>
