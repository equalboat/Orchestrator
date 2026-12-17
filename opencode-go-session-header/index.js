export const name = 'opencode-go-session-header'

/**
 * OpenCode Go rejects requests without an `x-opencode-session` header.
 * The installed catalog provider adds it for its own models; this listener
 * supplies the same header for a hand-declared OpenCode Go route (used for
 * models the installed catalog does not know yet).
 */
export function apply(ctx) {
  ctx.on('llm-pi-ai/request-headers', (request, headers, next) => {
    if (request.provider === 'opencode-go-fast' && !headers.has('x-opencode-session')) {
      const session = request.sessionId ?? `dsh-aux-${request.purpose ?? 'call'}`
      headers.set('x-opencode-session', String(session))
    }
    return next()
  })
}
