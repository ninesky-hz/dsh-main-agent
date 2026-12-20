/**
 * Cordis context-root lookup across the 4.1 -> 4.2 boundary.
 *
 * Cordis 4.1 and earlier exposed the root context as a real `ctx.root` property
 * (the proxy's `Reflect.has` check short-circuited the inject guard). Cordis
 * 4.2 removed that property: the root is now reachable only through the
 * `Context.root` symbol (`Symbol.for('cordis.root')`), and reading `ctx.root`
 * on a plugin fiber throws `cannot get property "root" without inject`.
 *
 * Reading the symbol through the global registry keeps this module free of a
 * runtime import of `@deepseek-ai/cordis` (tests run without the host bundle).
 */

const ROOT_SYMBOL = Symbol.for('cordis.root')

/**
 * Resolve the root context of `ctx` on Cordis 4.1 (getter) and 4.2+ (symbol).
 * Falls back to `ctx` itself when neither shape exists.
 *
 * @param {any} ctx
 * @returns {any}
 */
export function getContextRoot(ctx) {
  if (ctx === null || ctx === undefined) return ctx
  try {
    const root = ctx.root
    if (root !== undefined) return root
  } catch {
    // Cordis 4.2+: `ctx.root` is not declared; use the symbol below.
  }
  try {
    const root = ctx[ROOT_SYMBOL]
    if (root !== undefined) return root
  } catch {
    // Host without a Cordis proxy: fall back to the context itself.
  }
  return ctx
}
