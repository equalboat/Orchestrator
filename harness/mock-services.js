'use strict';

// In-memory model and GitHub stand-ins for the local dry run and tests.
// No network, credentials, client data, or real GitHub mutations are used.

class MockModelGateway {
  constructor({ availableModels = [], handlers = {} }) {
    this.availableModels = new Set(availableModels);
    this.handlers = handlers;
    this.calls = [];
  }

  async complete(request) {
    if (!this.availableModels.has(request.modelId)) {
      throw new Error(`Mock model unavailable: ${request.modelId}`);
    }
    this.calls.push({
      role: request.role,
      stage: request.stage || null,
      modelId: request.modelId,
      effort: request.effort ?? null,
    });
    const handler = this.handlers[request.role];
    if (typeof handler !== 'function') throw new Error(`No mock handler for ${request.role}.`);
    return handler(request);
  }
}

function clone(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

class MockGitHub {
  constructor({ branches = ['main'], pullRequests = [], startNumber = 500 } = {}) {
    this.branches = [...branches];
    this.pullRequests = clone(pullRequests);
    this.calls = [];
    this.nextNumber = startNumber;
  }

  async listBranches() {
    this.calls.push({ operation: 'listBranches' });
    return [...this.branches];
  }

  async listOpenPullRequests() {
    this.calls.push({ operation: 'listOpenPullRequests' });
    return this.pullRequests
      .filter(pr => pr.state === 'open')
      .map(pr => clone(pr));
  }

  async createDraftPullRequest(input) {
    this.calls.push({ operation: 'createDraftPullRequest', issueRef: input.issueRef, branch: input.branch });
    const number = this.nextNumber++;
    const pr = {
      number,
      title: input.title,
      body: input.body || '',
      state: 'open',
      isDraft: true,
      harnessCreated: true,
      headRefName: input.branch,
      baseRefName: input.baseBranch,
      linkedIssues: [input.issueRef],
      url: `https://github.example.invalid/${input.issueRef}/pull/${number}`,
    };
    this.pullRequests.push(pr);
    return clone(pr);
  }

  async mergePullRequest({ pullNumber, approval, role }) {
    this.calls.push({ operation: 'mergePullRequest', pullNumber, approvedBy: approval && approval.by, role });
    const pr = this.pullRequests.find(p => p.number === pullNumber);
    if (!pr) throw new Error(`Mock PR not found: ${pullNumber}`);
    pr.state = 'merged';
    return clone(pr);
  }
}

module.exports = { MockModelGateway, MockGitHub };
