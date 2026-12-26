/**
 * Small persisted preference for the API import consent checkbox.
 *
 * Imported scripts are disabled by default unless the user explicitly consents
 * during import. Once they consent, the choice is remembered so the dialog
 * does not ask again on later imports. Per-collection trust lives on the
 * collection itself (see withCollectionScriptsTrust).
 */
import { bridgeStorage, readJsonFile, writeJsonFile, type StorageLike } from '../stores';

export const API_IMPORT_PREFERENCES_FILE = 'api_import.json';

export interface ApiImportPreferences {
  trustImportedScripts: boolean;
}

const DEFAULT_PREFERENCES: ApiImportPreferences = {
  trustImportedScripts: false,
};

export async function loadApiImportPreferences(
  storage: StorageLike = bridgeStorage(),
): Promise<ApiImportPreferences> {
  const raw = await readJsonFile<Record<string, unknown>>(
    storage,
    API_IMPORT_PREFERENCES_FILE,
    {},
  );
  return {
    trustImportedScripts: raw?.['trustImportedScripts'] === true,
  };
}

export async function saveApiImportPreferences(
  preferences: Partial<ApiImportPreferences>,
  storage: StorageLike = bridgeStorage(),
): Promise<ApiImportPreferences> {
  const current = await loadApiImportPreferences(storage);
  const next: ApiImportPreferences = {
    ...DEFAULT_PREFERENCES,
    ...current,
    ...(preferences.trustImportedScripts !== undefined
      ? { trustImportedScripts: preferences.trustImportedScripts === true }
      : {}),
  };
  await writeJsonFile(storage, API_IMPORT_PREFERENCES_FILE, next);
  return next;
}
