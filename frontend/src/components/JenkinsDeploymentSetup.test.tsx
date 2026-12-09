import { render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as api from '../lib/api';
import JenkinsDeploymentSetup from './JenkinsDeploymentSetup';

describe('JenkinsDeploymentSetup', () => {
  afterEach(() => { vi.restoreAllMocks(); delete (window as { bankaiDesktop?: unknown }).bankaiDesktop; });

  it('tells a local-Jenkins user that Bankai Desktop provisions the verification agent', async () => {
    vi.spyOn(api, 'getJenkinsDeploymentSettings').mockResolvedValue({ configuration: { enabled: true, environment: 'staging', containerPort: 8080, jobUrl: 'http://localhost:8080/job/bankai-verify-x/' } } as never);
    vi.spyOn(api, 'getGithubConnection').mockResolvedValue({ connected: false } as never);
    vi.spyOn(api, 'getJenkinsCheckoutSetup').mockResolvedValue({ imageBuildReady: true, imageBuildMessage: '' } as never);
    (window as { bankaiDesktop?: unknown }).bankaiDesktop = { getJenkinsConnection: () => Promise.resolve({ url: 'http://localhost:8080' }) };
    render(<JenkinsDeploymentSetup projectId="p1" />);
    const note = await waitFor(() => screen.getByText(/connected to local Jenkins/));
    expect(note.textContent).toMatch(/Bankai Desktop starts the verification agent/);
    expect(note.textContent).not.toMatch(/no automatically provisioned trusted worker|trusted-docker cloud/);
  });

  it('warns that deployment cannot run when the repository builds no image', async () => {
    vi.spyOn(api, 'getJenkinsDeploymentSettings').mockResolvedValue({ configuration: { enabled: true, environment: 'staging', containerPort: 8080, jobUrl: 'http://localhost:8080/job/bankai-verify-x/' } } as never);
    vi.spyOn(api, 'getGithubConnection').mockResolvedValue({ connected: true } as never);
    vi.spyOn(api, 'getJenkinsCheckoutSetup').mockResolvedValue({ imageBuildReady: false, imageBuildMessage: 'Add a Dockerfile at the root of main.' } as never);
    render(<JenkinsDeploymentSetup projectId="p1" />);
    expect((await screen.findByRole('alert')).textContent).toContain('Add a Dockerfile at the root of main.');
  });
});
