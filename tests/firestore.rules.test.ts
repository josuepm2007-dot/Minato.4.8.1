import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = process.cwd();
const RULES_PATH = path.join(ROOT, 'firestore.rules');
const BLUEPRINT_PATH = path.join(ROOT, 'firebase-blueprint.json');

describe('Firestore security rules & schema blueprint hardening', () => {
  const rulesText = fs.readFileSync(RULES_PATH, 'utf-8');
  const blueprint = JSON.parse(fs.readFileSync(BLUEPRINT_PATH, 'utf-8')) as {
    entities: Record<string, { properties?: Record<string, unknown> }>;
    firestore: Record<string, unknown>;
  };

  it('enforces global default-deny safety net and verified ownership checks', () => {
    expect(rulesText).toContain('match /{document=**} {\n      allow read, write: if false;');
    expect(rulesText).toContain('function isVerifiedUser()');
    expect(rulesText).toContain('request.auth.token.email_verified == true');
    expect(rulesText).toContain('function isOwner(userId)');
    expect(rulesText).toContain('allow list: if false;');
  });

  it('enforces immutable ownerId/createdAt and strict affectedKeys() allowlists on all mutable collections', () => {
    const requiredUpdateChecks = [
      "affectedKeys().hasOnly(['email', 'displayName', 'selectedProvider', 'updatedAt'])",
      "affectedKeys().hasOnly(['name', 'type', 'url', 'model', 'key', 'backupKeys', 'enabled', 'priority', 'updatedAt'])",
      "affectedKeys().hasOnly(['name', 'role', 'specialty', 'providerName', 'modelId', 'systemInstructions', 'canWriteFiles', 'enabled', 'updatedAt'])",
      "affectedKeys().hasOnly(['scope', 'scopeId', 'tier', 'title', 'content', 'pinned', 'updatedAt'])",
      "affectedKeys().hasOnly(['title', 'mode', 'maxRounds', 'freeModeOnly', 'updatedAt'])",
    ];
    for (const check of requiredUpdateChecks) {
      expect(rulesText).toContain(check);
    }
    expect(rulesText).toContain('allow update: if false;');
    expect(rulesText).toContain('incoming().ownerId == existing().ownerId');
    expect(rulesText).toContain('incoming().createdAt == existing().createdAt');
    expect(rulesText).toContain('incoming().updatedAt == request.time');
  });

  it('keeps firebase-blueprint.json synchronized with Firestore collections, projects, tasks, and 3-tier memory', () => {
    expect(blueprint.entities.MemoryItemDoc.properties?.tier).toBeDefined();
    expect(blueprint.entities.ProjectDoc).toBeDefined();
    expect(blueprint.entities.ProjectVersionDoc).toBeDefined();
    expect(blueprint.entities.ProjectResearchDoc).toBeDefined();
    expect(blueprint.entities.TaskDoc).toBeDefined();
    expect(blueprint.firestore['/users/{userId}']).toBeDefined();
    expect(blueprint.firestore['/users/{userId}/projects/{projectId}']).toBeDefined();
    expect(blueprint.firestore['/users/{userId}/projects/{projectId}/versions/{versionId}']).toBeDefined();
    expect(blueprint.firestore['/users/{userId}/projects/{projectId}/research/{researchId}']).toBeDefined();
    expect(blueprint.firestore['/users/{userId}/tasks/{taskId}']).toBeDefined();
    expect(blueprint.firestore['/users/{userId}/providers/{providerId}']).toBeDefined();
    expect(blueprint.firestore['/users/{userId}/agents/{agentId}']).toBeDefined();
    expect(blueprint.firestore['/users/{userId}/memory/{memoryId}']).toBeDefined();
    expect(blueprint.firestore['/users/{userId}/globalSessions/{sessionId}']).toBeDefined();
    expect(rulesText).toContain('function isValidProject(data, userId, projectId)');
    expect(rulesText).toContain('function isValidProjectVersion(data, userId, projectId, versionId)');
    expect(rulesText).toContain('function isValidProjectResearch(data, userId, projectId)');
    expect(rulesText).toContain('function isValidTask(data, userId)');
  });

  it('supports >= 5 backup keys per provider with optional resilience metadata in firestore.rules', () => {
    expect(rulesText).toContain('data.backupKeys.size() <= 100');
    expect(rulesText).toContain("['id', 'label', 'key', 'exhausted', 'enabled', 'priority', 'weight']");
  });

  it('configures firebase.json and .firebaserc for gentle-scout-bc43l and the named Firestore database', () => {
    const firebaseJson = JSON.parse(
      fs.readFileSync(path.join(ROOT, 'firebase.json'), 'utf-8')
    ) as { firestore?: { database?: string; rules?: string } };
    const firebaserc = JSON.parse(
      fs.readFileSync(path.join(ROOT, '.firebaserc'), 'utf-8')
    ) as { projects?: { default?: string } };
    const bpProvider = blueprint.entities.ProviderDoc.properties?.backupKeys as {
      maxItems?: number;
    };

    expect(firebaseJson.firestore?.database).toBe(
      'ai-studio-minatoaistudio-1e0f02f7-4255-4b87-882b-0af3351a1253'
    );
    expect(firebaseJson.firestore?.rules).toBe('firestore.rules');
    expect(firebaserc.projects?.default).toBe('gentle-scout-bc43l');
    expect(bpProvider?.maxItems).toBe(100);
  });
});
