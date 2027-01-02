import { request } from './api';
import type { CharacterDossierComposeRequest, CharacterDossierComposeResult, DossierSlotDef } from './dossierConfig';

export function composeDossierViaApi(projectId: string, input: CharacterDossierComposeRequest): Promise<CharacterDossierComposeResult> {
  return request<CharacterDossierComposeResult>('/v1/projects/' + projectId + '/character-dossier', { method: 'POST', body: input });
}

export function dossierSlotsMeta(projectId: string): Promise<{ slots: DossierSlotDef[]; width: number; height: number }> {
  return request('/v1/projects/' + projectId + '/character-dossier/slots');
}
