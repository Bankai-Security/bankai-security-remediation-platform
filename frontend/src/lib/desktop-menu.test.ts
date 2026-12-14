import { describe, expect, it } from 'vitest';
import { menuCommandTarget, menuContextFor } from './desktop-menu';

describe('macOS menu bar bridge', () => {
  it('reports the open project and page', () => {
    expect(menuContextFor('/workspace/p-1/jenkins', true)).toEqual({ signedIn: true, projectId: 'p-1', page: 'jenkins' });
    expect(menuContextFor('/workspace/p-1/intake/abc', true)).toEqual({ signedIn: true, projectId: 'p-1', page: 'intake' });
    expect(menuContextFor('/workspace/p-1/settings', true)).toEqual({ signedIn: true, projectId: 'p-1', page: null });
    expect(menuContextFor('/projects', true)).toEqual({ signedIn: true, projectId: null, page: null });
    expect(menuContextFor('/workspace/p-1/jenkins', false)).toEqual({ signedIn: false, projectId: null, page: null });
  });

  it('turns menu commands into in-app destinations', () => {
    const inProject = { signedIn: true, projectId: 'p-1', page: 'overview' };
    expect(menuCommandTarget('newProject', inProject)).toBe('/projects/new');
    expect(menuCommandTarget('accountSettings', inProject)).toBe('/settings');
    expect(menuCommandTarget('projectSettings', inProject)).toBe('/workspace/p-1/settings');
    expect(menuCommandTarget('page:triage', inProject)).toBe('/workspace/p-1/triage');
    expect(menuCommandTarget('signOut', inProject)).toBe('signOut');
  });

  it('ignores commands that do not apply now', () => {
    const signedOut = { signedIn: false, projectId: null, page: null };
    expect(menuCommandTarget('newProject', signedOut)).toBeNull();
    expect(menuCommandTarget('terms', signedOut)).toBe('/terms');
    expect(menuCommandTarget('page:triage', { signedIn: true, projectId: null, page: null })).toBeNull();
    expect(menuCommandTarget('page:../../admin', { signedIn: true, projectId: 'p-1', page: null })).toBeNull();
    expect(menuCommandTarget('rm -rf', { signedIn: true, projectId: 'p-1', page: null })).toBeNull();
  });
});
