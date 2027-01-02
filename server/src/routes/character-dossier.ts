import type { FastifyInstance } from 'fastify';
import type { Database } from '../db/database.js';
import type { MediaStore } from '../media/store.js';
import { requireActor } from '../auth.js';
import { requireProjectPermission } from '../domain/projects.js';
import {
  CHARACTER_DOSSIER_SLOTS, DEFAULT_EXPRESSION_LABELS, DOSSIER_HEIGHT, DOSSIER_WIDTH,
  composeCharacterDossier, type CharacterDossierInput,
} from '../domain/character-dossier-layout.js';

export interface CharacterDossierRouteOptions {
  mediaStore?: MediaStore;
  ffmpegPath?: string;
  fontPath?: string;
}

export function registerCharacterDossierRoutes(
  app: FastifyInstance,
  db: Database,
  options: CharacterDossierRouteOptions = {},
): void {
  app.get('/v1/projects/:projectId/character-dossier/slots', async (request) => {
    const actor = requireActor(request);
    const { projectId } = request.params as { projectId: string };
    await requireProjectPermission(db, actor, projectId, 'read');
    return {
      slots: CHARACTER_DOSSIER_SLOTS,
      defaultExpressionLabels: DEFAULT_EXPRESSION_LABELS,
      width: DOSSIER_WIDTH,
      height: DOSSIER_HEIGHT,
      themes: [
        { key: 'light', label: '浅色杂志档案风' },
        { key: 'dark', label: '深色设定集档案风' },
      ],
      localOnly: true,
      billing: 'none',
    };
  });

  app.post('/v1/projects/:projectId/character-dossier', async (request) => {
    const actor = requireActor(request);
    const { projectId } = request.params as { projectId: string };
    await requireProjectPermission(db, actor, projectId, 'content_write');
    const body = (request.body && typeof request.body === 'object' ? request.body : {}) as CharacterDossierInput & Record<string, unknown>;
    return composeCharacterDossier(db, actor, projectId, body, {
      ...(options.mediaStore ? { mediaStore: options.mediaStore } : {}),
      ...(options.ffmpegPath ? { ffmpegPath: options.ffmpegPath } : {}),
      ...(options.fontPath ? { fontPath: options.fontPath } : {}),
    });
  });
}
