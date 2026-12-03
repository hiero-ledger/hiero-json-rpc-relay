// SPDX-License-Identifier: Apache-2.0

import { expect } from 'chai';

import { logsRequestLimitPerThread } from '../../../../src/config-service/services/logsRequestLimit';

describe('logsRequestLimitPerThread', () => {
  it('should keep 0 as disabled, with or without worker threads', () => {
    expect(logsRequestLimitPerThread(0, false, 4)).to.equal(0);
    expect(logsRequestLimitPerThread(0, true, 4)).to.equal(0);
  });

  it('should give the whole limit to the only thread when the worker pool is disabled', () => {
    expect(logsRequestLimitPerThread(100, false, 4)).to.equal(100);
  });

  it('should split the limit between the main thread and the worker threads', () => {
    expect(logsRequestLimitPerThread(100, true, 4)).to.equal(20);
    expect(logsRequestLimitPerThread(101, true, 4)).to.equal(20);
  });

  it('should leave every thread at least one permit', () => {
    expect(logsRequestLimitPerThread(3, true, 4)).to.equal(1);
  });
});
