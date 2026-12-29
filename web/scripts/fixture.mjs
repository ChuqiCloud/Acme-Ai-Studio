/**
 * Per-run project fixture for the studio browser check.
 *
 * It creates a private project owned by the seeded `director` user, binds a character look and a
 * scene to five shots (the precondition a compiled skill plan needs to be confirmable), and sets a
 * budget deliberately below the first quote so the narrowing path is exercised for real.
 */
const api = process.env.ACME_API_URL ?? 'http://127.0.0.1:8787';

async function call(token, method, path, body) {
  const response = await fetch(api + path, {
    method,
    headers: {
      ...(token === null ? {} : { authorization: 'Bearer ' + token }),
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  const parsed = text.length === 0 ? null : JSON.parse(text);
  if (!response.ok) throw new Error(method + ' ' + path + ' -> ' + response.status + ' ' + text.slice(0, 300));
  return parsed;
}

export async function createFixture(ownerToken) {
  const project = await call(ownerToken, 'POST', '/v1/projects', {
    name: '雾港夜航', template: 'live_drama', aspect: '16:9',
    // The full six-skill quote costs 133.00; 90.00 forces a narrowing suggestion and still fits
    // the narrower two-shot quote afterwards.
    budgetLimit: 9000,
  });
  const character = await call(ownerToken, 'POST', '/v1/projects/' + project.id + '/assets', {
    kind: 'character', name: '阿遥', revision: { label: '橙色风衣', attributes: { hair: 'short' } },
  });
  const sceneAsset = await call(ownerToken, 'POST', '/v1/projects/' + project.id + '/assets', {
    kind: 'scene', name: '南岬灯塔', revision: { label: '雨夜', attributes: { time: 'night' } },
  });
  const shots = [
    ['雾港全景', 'wide', 'static'],
    ['灯塔第一次闪烁', 'medium', 'push'],
    ['阿遥抬头看灯', 'close', 'static'],
    ['雨夜里的背影', 'medium', 'pan'],
    ['船离岸', 'wide', 'pull'],
  ];
  const created = [];
  for (const [index, [title, shotSize, cameraMove]] of shots.entries()) {
    created.push(await call(ownerToken, 'POST', '/v1/projects/' + project.id + '/shots', {
      title, shotNo: index + 1, shotSize, cameraMove, durationFrames: 120,
      bindings: [
        { assetRevisionId: character.revisions[0].id, role: 'character' },
        { assetRevisionId: sceneAsset.revisions[0].id, role: 'scene' },
      ],
    }));
  }
  const conversation = await call(ownerToken, 'POST', '/v1/projects/' + project.id + '/conversations', { title: '雾港夜航 · 第 1 集' });
  await call(ownerToken, 'PUT', '/v1/conversations/' + conversation.id + '/shot-scope', { mode: 'shots', shotIds: created.map((s) => s.id) });
  return { projectId: project.id, conversationId: conversation.id, shotIds: created.map((s) => s.id) };
}
