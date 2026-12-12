import { createLogger } from "#internal/logging.js";
import {
  DynamicSkillManifestKey,
  SandboxKey,
  SessionDynamicSkillRuntimeRevisionKey,
} from "#context/keys.js";
import { toErrorMessage } from "#shared/errors.js";
import {
  ALLOWED_DYNAMIC_SKILL_EVENTS,
  isBrandedSkillEntry,
} from "#shared/dynamic-tool-definition.js";
import {
  normalizeSkillPackage,
  removeSkillPackageFileFromSandbox,
  removeSkillPackageFromSandbox,
  writeSkillPackageToSandbox,
} from "#shared/skill-package.js";
import { ContextKey } from "#context/key.js";
import { buildResolveContext } from "#context/dynamic-resolve-context.js";
import { formatAvailableSkillsSection } from "#execution/skills/instructions.js";
import { resolveSandboxSkillRoot } from "#shared/skill-paths.js";
const log = createLogger(`dynamic-skills`);
function qualifyDynamicSkillNames(e, t, n) {
  let r = Object.keys(n),
    i = [];
  if (r.length === 0) return i;
  if (t) return (i.push({ name: e.slug, entryKey: r[0], entry: n[r[0]] }), i);
  let a = e.extensionNamespace === void 0 ? `` : `${e.extensionNamespace}__`;
  for (let e of r) i.push({ name: `${a}${e}`, entryKey: e, entry: n[e] });
  return i;
}
async function formatDynamicSkillAnnouncement(e) {
  let t = await e.ctx.require(SandboxKey).get(),
    r = t === null ? void 0 : await resolveSandboxSkillRoot({ sandbox: t });
  return (
    formatAvailableSkillsSection(Object.values(e.manifest).flat(), {
      skillRoot: r,
    }) ?? ``
  );
}
const PendingSkillAnnouncementKey = new ContextKey(`eve.pendingSkillAnnouncement`);
async function dispatchDynamicSkillEvent(e) {
  let { ctx: o, resolvers: s, event: c, messages: l } = e;
  if (o.get(PendingSkillAnnouncementKey) === void 0) {
    let e = o.get(DynamicSkillManifestKey);
    e !== void 0 &&
      Object.keys(e).length > 0 &&
      o.setVirtualContext(
        PendingSkillAnnouncementKey,
        await formatDynamicSkillAnnouncement({ ctx: o, manifest: e }),
      );
  }
  if (!ALLOWED_DYNAMIC_SKILL_EVENTS.has(c.type)) return;
  let u = s.filter((e) => e.eventNames.includes(c.type));
  if (u.length === 0) return;
  let d = buildResolveContext(o, l),
    f = o.get(DynamicSkillManifestKey) ?? {},
    p = [],
    m = await Promise.allSettled(
      u.map(async (e) => {
        let t = e.events[c.type];
        if (t === void 0) return null;
        let n = await t(c, d);
        if (n == null) return { resolver: e, named: [] };
        let r, i;
        return (
          isBrandedSkillEntry(n) ? ((r = { _single: n }), (i = !0)) : ((r = n), (i = !1)),
          { resolver: e, named: qualifyDynamicSkillNames(e, i, r) }
        );
      }),
    );
  for (let e of m) {
    if (e.status === `rejected`) {
      log.error(`Dynamic skill resolver (${c.type}) threw — skipping.`, {
        error: toErrorMessage(e.reason),
      });
      continue;
    }
    e.value !== null &&
      p.push({
        resolver: e.value.resolver,
        skills: e.value.named.map(({ name: e, entry: t }) =>
          normalizeSkillPackage({ ...t, name: e }),
        ),
      });
  }
  if (p.length === 0) return;
  let h = { ...f };
  for (let { resolver: e, skills: t } of p)
    t.length === 0
      ? delete h[e.slug]
      : (h[e.slug] = t.map((e) => ({
          description: e.description,
          files: e.files.map((e) => e.relativePath),
          name: e.name,
        })));
  let g = new Map();
  for (let [e, t] of Object.entries(h))
    for (let { name: n } of t) {
      let t = g.get(n);
      if (t !== void 0)
        throw Error(
          `Dynamic skill "${n}" from resolver "${e}" collides with dynamic resolver "${t}". Namespace the map key manually, e.g. "${e}__${n}".`,
        );
      g.set(n, e);
    }
  let _ = await o.require(SandboxKey).get();
  if (_ !== null) {
    let e = new Set(
        Object.values(h)
          .flat()
          .map((e) => e.name),
      ),
      t = new Set();
    for (let { resolver: n } of p) for (let r of f[n.slug] ?? []) e.has(r.name) || t.add(r.name);
    for (let e of t) await removeSkillPackageFromSandbox({ name: e, sandbox: _ });
    // A package is written over the old one: a file its new version dropped stayed readable under
    // the old path. The manifest lists each skill's files, and a file the same skill no longer
    // carries is removed; a manifest written before this list names nothing to remove.
    for (let { resolver: e, skills: t } of p)
      for (let n of t) {
        let r = (f[e.slug] ?? []).find((e) => e.name === n.name)?.files;
        if (!Array.isArray(r)) continue;
        let i = new Set(n.files.map((e) => e.relativePath));
        for (let e of r)
          typeof e == `string` &&
            !i.has(e) &&
            (await removeSkillPackageFileFromSandbox({
              name: n.name,
              relativePath: e,
              sandbox: _,
            }));
      }
    await Promise.all(
      p.flatMap(({ skills: e }) =>
        e.map((t) => writeSkillPackageToSandbox({ sandbox: _, skill: t })),
      ),
    );
  }
  (o.set(DynamicSkillManifestKey, h),
    o.setVirtualContext(
      PendingSkillAnnouncementKey,
      await formatDynamicSkillAnnouncement({ ctx: o, manifest: h }),
    ));
}
async function refreshDynamicSessionSkillsForRuntimeRevision(e) {
  if (e.ctx.get(SessionDynamicSkillRuntimeRevisionKey) === e.runtimeRevision) return;
  let t = e.ctx.get(DynamicSkillManifestKey) ?? {};
  (e.ctx.set(DynamicSkillManifestKey, {}),
    e.ctx.setVirtualContext(
      PendingSkillAnnouncementKey,
      await formatDynamicSkillAnnouncement({ ctx: e.ctx, manifest: {} }),
    ));
  let n = await e.ctx.require(SandboxKey).get();
  if (n !== null)
    for (let r of new Set(
      Object.values(t)
        .flat()
        .map((e) => e.name),
    ))
      await removeSkillPackageFromSandbox({ name: r, sandbox: n });
  (await dispatchDynamicSkillEvent({
    ctx: e.ctx,
    resolvers: e.resolvers,
    event: e.event,
    messages: e.messages,
  }),
    e.ctx.set(SessionDynamicSkillRuntimeRevisionKey, e.runtimeRevision));
}
export {
  PendingSkillAnnouncementKey,
  dispatchDynamicSkillEvent,
  refreshDynamicSessionSkillsForRuntimeRevision,
};
