export async function readInboxSession(request, db, hash) {
  const token = request.headers.get('Cookie')?.match(/(?:^|;\s*)__Host-inbox=([a-f0-9-]{36})(?:;|$)/)?.[1];
  const digest = token && await hash('session:' + token);
  const session = digest && await db.prepare('SELECT 1 FROM inbox_sessions WHERE digest=? AND expires>unixepoch()').bind(digest).first();
  return { digest, session };
}
