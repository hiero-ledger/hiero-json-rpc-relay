// SPDX-License-Identifier: Apache-2.0
import { expect } from 'chai';

import { ConfigService } from '../../../../src/config-service/services';
import mainConstants from '../../../../src/relay/lib/constants';
import {
  type IParamValidation,
  OBJECTS_VALIDATIONS,
  TYPES,
  validateParams,
} from '../../../../src/relay/lib/validators';
import * as Constants from '../../../../src/relay/lib/validators/constants';
import { validateSchema } from '../../../../src/relay/lib/validators/objectTypes';
import { isValidAndNonNullableParam, validateObject } from '../../../../src/relay/lib/validators/utils';
import { withOverriddenEnvsInMochaTest } from '../../helpers';

describe('Validator', async () => {
  function expectInvalidParam(index: number | string, message: string, paramValue?: string): string {
    return `Invalid parameter ${index}: ${message}${paramValue ? `, value: ${paramValue}` : ''}`;
  }

  function expectUnknownParam(index: number | string, object: string, message: string): string {
    return `Invalid parameter '${index}' for ${object}: ${message}`;
  }

  function expectInvalidObject(index: number | string, message: string, object: string, paramValue: string): string {
    return `Invalid parameter '${index}' for ${object}: ${message}, value: ${paramValue}`;
  }

  describe('normalises missing params', async () => {
    it('treats null params as an empty array', async () => {
      const validation: Record<number, IParamValidation> = { 0: { type: 'address', required: false } };
      expect(() => validateParams(null, validation)).to.not.throw();
    });

    it('still reports required params as missing when params is null', async () => {
      const validation: Record<number, IParamValidation> = { 0: { type: 'address', required: true } };
      expect(() => validateParams(null, validation)).to.throw('Missing value for required parameter 0');
    });
  });

  describe('validates Address type correctly', async () => {
    const validation: Record<number, IParamValidation> = { 0: { type: 'address', required: false } };

    it('throws an error if address hash is smaller than 20bytes', async () => {
      expect(() => validateParams(['0x4422E9088662'], validation)).to.throw(
        expectInvalidParam(0, Constants.ADDRESS_ERROR, '0x4422E9088662'),
      );
    });

    it('throws an error if address is larger than 20bytes', async () => {
      expect(() => validateParams(['0x4422E9088662c44604189B2aA3ae8eE282fceBB7b7b7'], validation)).to.throw(
        expectInvalidParam(0, Constants.ADDRESS_ERROR, '0x4422E9088662c44604189B2aA3ae8eE282fceBB7b7b7'),
      );
    });

    it('throws an error if address is NOT 0x prefixed', async () => {
      expect(() => validateParams(['4422E9088662c44604189B2aA3ae8eE282fceBB7'], validation)).to.throw(
        expectInvalidParam(0, Constants.ADDRESS_ERROR, '4422E9088662c44604189B2aA3ae8eE282fceBB7'),
      );
    });

    it('throws an error if address is other type', async () => {
      expect(() => validateParams(['random string'], validation)).to.throw(
        expectInvalidParam(0, Constants.ADDRESS_ERROR, 'random string'),
      );
      expect(() => validateParams(['123'], validation)).to.throw(expectInvalidParam(0, Constants.ADDRESS_ERROR, '123'));
      expect(() => validateParams([[]], validation)).to.throw(expectInvalidParam(0, Constants.ADDRESS_ERROR, ''));
      expect(() => validateParams([{}], validation)).to.throw(expectInvalidParam(0, Constants.ADDRESS_ERROR, '{}'));
    });

    it('does not throw an error if address is valid', async () => {
      const result = validateParams(['0x4422E9088662c44604189B2aA3ae8eE282fceBB7'], validation);

      expect(result).to.eq(undefined);
    });

    it('does not throw an error if address is long-zero address', async () => {
      const result = validateParams(['0x0000000000000000000000000000000000000408'], validation);

      expect(result).to.eq(undefined);
    });
  });

  describe('validates Array type correctly', async () => {
    const validation: Record<number, IParamValidation> = { 0: { type: 'array', required: false } };
    const error = TYPES['array'].error;

    it('throws an error if the param is not an array', async () => {
      expect(() => validateParams(['random string'], validation)).to.throw(
        expectInvalidParam(0, error, 'random string'),
      );
      expect(() => validateParams([123], validation)).to.throw(expectInvalidParam(0, error, '123'));
      expect(() => validateParams([true], validation)).to.throw(expectInvalidParam(0, error, 'true'));
      expect(() => validateParams([{}], validation)).to.throw(expectInvalidParam(0, error, '{}'));
    });

    it('does not throw an error if param is array', async () => {
      expect(validateParams([['0x1']], validation)).to.eq(undefined);
    });
  });

  describe('validates rewardPercentiles type correctly', async () => {
    const validation: Record<number, IParamValidation> = { 0: { type: 'rewardPercentiles', required: false } };
    const error = Constants.REWARD_PERCENTILES_ERROR;

    it('throws an error if the param is not an array', async () => {
      expect(() => validateParams(['random string'], validation)).to.throw(
        expectInvalidParam(0, error, 'random string'),
      );
      expect(() => validateParams([123], validation)).to.throw(expectInvalidParam(0, error, '123'));
      expect(() => validateParams([{}], validation)).to.throw(expectInvalidParam(0, error, '{}'));
    });

    it('throws an error if an element is below 0', async () => {
      expect(() => validateParams([[-1, 50]], validation)).to.throw(expectInvalidParam(0, error, '[-1,50]'));
    });

    it('throws an error if an element is above 100', async () => {
      expect(() => validateParams([[50, 150]], validation)).to.throw(expectInvalidParam(0, error, '[50,150]'));
    });

    it('throws an error if an element is not a number', async () => {
      expect(() => validateParams([[25, '50']], validation)).to.throw(expectInvalidParam(0, error, '[25,"50"]'));
    });

    it('throws an error if the array exceeds the maximum allowed size', async () => {
      const oversized = Array(mainConstants.FEE_HISTORY_REWARD_PERCENTILES_MAX_SIZE + 1).fill(50);
      expect(() => validateParams([oversized], validation)).to.throw(
        expectInvalidParam(0, error, `[${oversized.join(',')}]`),
      );
    });

    it('does not throw an error for an array at the maximum allowed size', async () => {
      const maxSized = Array(mainConstants.FEE_HISTORY_REWARD_PERCENTILES_MAX_SIZE).fill(50);
      expect(validateParams([maxSized], validation)).to.eq(undefined);
    });

    it('does not throw an error for an empty array', async () => {
      expect(validateParams([[]], validation)).to.eq(undefined);
    });

    it('does not throw an error for valid percentiles including bounds', async () => {
      expect(validateParams([[0, 25.5, 50, 100]], validation)).to.eq(undefined);
    });
  });

  describe('validates blockHash type correctly', async () => {
    const validation: Record<number, IParamValidation> = { 0: { type: 'blockHash', required: false } };

    it('throws an error if block hash is smaller than 32bytes', async () => {
      expect(() => validateParams(['0xdec54931fcfe'], validation)).to.throw(
        expectInvalidParam(0, Constants.BLOCK_HASH_ERROR, '0xdec54931fcfe'),
      );
    });

    it('throws an error if block hash is larger than 32bytes', async () => {
      expect(() =>
        validateParams(['0xdec54931fcfe053f3ffec90c1f7fd20158420b415054f15a4d16b63c528f70a8a8a8'], validation),
      ).to.throw(
        expectInvalidParam(
          0,
          Constants.BLOCK_HASH_ERROR,
          '0xdec54931fcfe053f3ffec90c1f7fd20158420b415054f15a4d16b63c528f70a8a8a8',
        ),
      );
    });

    it('throws an error if block hash is NOT 0x prefixed', async () => {
      expect(() =>
        validateParams(['dec54931fcfe053f3ffec90c1f7fd20158420b415054f15a4d16b63c528f70a8a8a8'], validation),
      ).to.throw(
        expectInvalidParam(
          0,
          Constants.BLOCK_HASH_ERROR,
          'dec54931fcfe053f3ffec90c1f7fd20158420b415054f15a4d16b63c528f70a8a8a8',
        ),
      );
    });

    it('throws an error if block hash is other type', async () => {
      expect(() => validateParams(['string'], validation)).to.throw(
        expectInvalidParam(0, Constants.BLOCK_HASH_ERROR, 'string'),
      );
      expect(() => validateParams([123], validation)).to.throw(
        expectInvalidParam(0, Constants.BLOCK_HASH_ERROR, '123'),
      );
      expect(() => validateParams([[]], validation)).to.throw(expectInvalidParam(0, Constants.BLOCK_HASH_ERROR, ''));
      expect(() => validateParams([{}], validation)).to.throw(expectInvalidParam(0, Constants.BLOCK_HASH_ERROR, '{}'));
    });

    it('does not throw an error if block hash is valid', async () => {
      const result = validateParams(['0xdec54931fcfe053f3ffec90c1f7fd20158420b415054f15a4d16b63c528f70a8'], validation);

      expect(result).to.eq(undefined);
    });
  });

  describe('validates blockNumber type correctly', async () => {
    const validation: Record<number, IParamValidation> = { 0: { type: 'blockNumber', required: false } };

    it('throws error if block number is decimal', async () => {
      expect(() => validateParams([123], validation)).to.throw(
        expectInvalidParam(0, Constants.BLOCK_NUMBER_ERROR, '123'),
      );
    });

    it('throws error if block number is NOT 0x prefixed hex', async () => {
      expect(() => validateParams(['000f'], validation)).to.throw(
        expectInvalidParam(0, Constants.BLOCK_NUMBER_ERROR, '000f'),
      );
    });

    it('throws error if block number is hex with leading zeros digits', async () => {
      expect(() => validateParams(['0x00000000000000a'], validation)).to.throw(
        expectInvalidParam(0, Constants.BLOCK_NUMBER_ERROR, '0x00000000000000a'),
      );
    });

    it('throws error if block number is greater than (2^53 – 1)', async () => {
      expect(() => validateParams(['0x20000000000007'], validation)).to.throw(
        expectInvalidParam(0, Constants.BLOCK_NUMBER_ERROR, '0x20000000000007'),
      );
    });

    it('throws error if block number contains invalid hex characters', async () => {
      expect(() => validateParams(['0xg'], validation)).to.throw(
        expectInvalidParam(0, Constants.BLOCK_NUMBER_ERROR, '0xg'),
      );
    });

    it('throws error if block number is not correct tag', async () => {
      expect(() => validateParams(['newest'], validation)).to.throw(
        expectInvalidParam(0, Constants.BLOCK_NUMBER_ERROR, 'newest'),
      );
    });

    it('throws error if block number is random type', async () => {
      expect(() => validateParams(['string'], validation)).to.throw(
        expectInvalidParam(0, Constants.BLOCK_NUMBER_ERROR, 'string'),
      );
      expect(() => validateParams([[]], validation)).to.throw(expectInvalidParam(0, Constants.BLOCK_NUMBER_ERROR, ''));
      expect(() => validateParams([{}], validation)).to.throw(
        expectInvalidParam(0, Constants.BLOCK_NUMBER_ERROR, '{}'),
      );
    });

    it('does not throw error when block number is valid hex', async () => {
      const result = validateParams(['0xf'], validation);

      expect(result).to.eq(undefined);
    });

    it('does not throw error when block number is valid tag', async () => {
      const validation: Record<number, IParamValidation> = { 0: { type: 'blockNumber', required: false } };

      expect(validateParams(['earliest'], validation)).to.eq(undefined);
      expect(validateParams(['pending'], validation)).to.eq(undefined);
      expect(validateParams(['latest'], validation)).to.eq(undefined);
    });
  });

  describe('validates boolean type correctly', async () => {
    const validation: Record<number, IParamValidation> = { 0: { type: 'boolean', required: true } };
    const error = TYPES['boolean'].error;

    it('throws an error if param is string', async () => {
      expect(() => validateParams(['true'], validation)).to.throw(expectInvalidParam(0, error, 'true'));
      expect(() => validateParams(['false'], validation)).to.throw(expectInvalidParam(0, error, 'false'));
    });

    it('throws an error if param is other type of truthy or falsy value', async () => {
      expect(() => validateParams([1], validation)).to.throw(expectInvalidParam(0, error, '1'));
      expect(() => validateParams([2], validation)).to.throw(expectInvalidParam(0, error, '2'));
    });

    it('throws an error if param is another type', async () => {
      expect(() => validateParams([123], validation)).to.throw(expectInvalidParam(0, error, '123'));
      expect(() => validateParams(['0x1'], validation)).to.throw(expectInvalidParam(0, error, '0x1'));
      expect(() => validateParams([[]], validation)).to.throw(expectInvalidParam(0, error, ''));
      expect(() => validateParams([{}], validation)).to.throw(expectInvalidParam(0, error, '{}'));
    });
  });

  describe('validates Filter Object type correctly', async () => {
    const validation: Record<number, IParamValidation> = { 0: { type: 'filter', required: true } };
    const error = TYPES['filter'].error;
    const name = 'FilterObject';

    it('throws an error if the param is not an Object', async () => {
      expect(() => validateParams(['0x1'], validation)).to.throw(expectInvalidParam(0, error, '0x1'));
      expect(() => validateParams([123], validation)).to.throw(expectInvalidParam(0, error, '123'));
      expect(() => validateParams([[]], validation)).to.throw(expectInvalidParam(0, error, ''));
      expect(() => validateParams([true], validation)).to.throw(expectInvalidParam(0, error, 'true'));
    });

    it('throws an error if both blockHash and fromBlock/toBlock are used', async () => {
      expect(() =>
        validateParams(
          [{ blockHash: '0xdec54931fcfe053f3ffec90c1f7fd20158420b415054f15a4d16b63c528f70a8', fromBlock: 'latest' }],
          validation,
        ),
      ).to.throw(expectInvalidParam(0, "Can't use both blockHash and toBlock/fromBlock"));
    });

    it('throws an error if the Filter Object properties are the wrong type', async () => {
      expect(() => validateParams([{ blockHash: 123 }], validation)).to.throw(
        expectInvalidObject('blockHash', Constants.BLOCK_HASH_ERROR, name, '123'),
      );
      expect(() => validateParams([{ toBlock: 123 }], validation)).to.throw(
        expectInvalidObject('toBlock', Constants.BLOCK_NUMBER_ERROR, name, '123'),
      );
      expect(() => validateParams([{ fromBlock: 123 }], validation)).to.throw(
        expectInvalidObject('fromBlock', Constants.BLOCK_NUMBER_ERROR, name, '123'),
      );
      expect(() => validateParams([{ address: '0x1' }], validation)).to.throw(
        expectInvalidObject('address', TYPES.addressFilter.error, name, '0x1'),
      );
      expect(() => validateParams([{ topics: {} }], validation)).to.throw(
        expectInvalidObject('topics', TYPES.topics.error, name, '{}'),
      );
      expect(() => validateParams([{ topics: [123] }], validation)).to.throw(
        expectInvalidObject('topics', TYPES.topics.error, name, '[123]'),
      );
    });

    it('does not throw an error for correct values', async () => {
      expect(
        validateParams(
          [{ blockHash: '0xdec54931fcfe053f3ffec90c1f7fd20158420b415054f15a4d16b63c528f70a8' }],
          validation,
        ),
      ).to.eq(undefined);
      expect(validateParams([{ toBlock: '0x2' }], validation)).to.eq(undefined);
      expect(validateParams([{ toBlock: 'latest' }], validation)).to.eq(undefined);
      expect(validateParams([{ fromBlock: '0x1' }], validation)).to.eq(undefined);
      expect(validateParams([{ fromBlock: 'earliest' }], validation)).to.eq(undefined);
      expect(validateParams([{ address: '0x4422E9088662c44604189B2aA3ae8eE282fceBB7' }], validation)).to.eq(undefined);
      expect(
        validateParams(
          [{ address: ['0x4422E9088662c44604189B2aA3ae8eE282fceBB7', '0x4422E9088662c44604189B2aA3ae8eE282fceBB8'] }],
          validation,
        ),
      ).to.eq(undefined);
      expect(
        validateParams(
          [{ topics: ['0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef'] }],
          validation,
        ),
      ).to.eq(undefined);
      expect(
        validateParams(
          [
            {
              topics: [
                [
                  '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef',
                  '0xea443924a9fba8d643a00daf0a7956ebc37fa4e9da82f07f80c34f0f5217edf9',
                ],
              ],
            },
          ],
          validation,
        ),
      ).to.eq(undefined);
    });
  });

  describe('validates topics type correctly', async () => {
    const validation: Record<number, IParamValidation> = { 0: { type: 'topics', required: false } };
    const topicsError = TYPES['topics'].error;
    it('throws an error if topics contains hash smaller than 32bytes', async () => {
      expect(() =>
        validateParams(
          [['0xddf252ad1be2c89', '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef']],
          validation,
        ),
      ).to.throw(
        expectInvalidParam(
          0,
          topicsError,
          '["0xddf252ad1be2c89","0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef"]',
        ),
      );
    });

    it('throws an error if topics contains hash larger than 32bytes', async () => {
      expect(() =>
        validateParams(
          [
            [
              '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef',
              '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3effffffffffff',
            ],
          ],
          validation,
        ),
      ).to.throw(
        expectInvalidParam(
          0,
          topicsError,
          '["0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef","0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3effffffffffff"]',
        ),
      );
    });

    it('throws an error if topics contains hashes NOT 0x prefixed', async () => {
      expect(() =>
        validateParams(
          [
            [
              '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef',
              'ddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef',
            ],
          ],
          validation,
        ),
      ).to.throw(
        expectInvalidParam(
          0,
          topicsError,
          '["0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef","ddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef"]',
        ),
      );
    });

    it('throws an error if topics is not array', async () => {
      expect(() => validateParams([123], validation)).to.throw(expectInvalidParam(0, topicsError, '123'));
      expect(() => validateParams(['0x1'], validation)).to.throw(expectInvalidParam(0, topicsError, '0x1'));
      expect(() => validateParams([{}], validation)).to.throw(expectInvalidParam(0, topicsError, '{}'));
    });

    it('does not throw an error if topics param is valid', async () => {
      const result = validateParams(
        [['0x790673a87ac19773537b2553e1dc7c451f659e0f75d1b69a706ad42d25cbdb55']],
        validation,
      );

      expect(result).to.eq(undefined);
    });

    it('does not throw an error if topics param is null', async () => {
      const result = validateParams(
        [[null, '0x790673a87ac19773537b2553e1dc7c451f659e0f75d1b69a706ad42d25cbdb55']],
        validation,
      );

      expect(result).to.eq(undefined);
    });

    it('should handle nested topic arrays', async () => {
      const result = validateParams(
        [
          [
            ['0x790673a87ac19773537b2553e1dc7c451f659e0f75d1b69a706ad42d25cbdb55'],
            ['0x790673a87ac19773537b2553e1dc7c451f659e0f75d1b69a706ad42d25cbdb56'],
          ],
        ],
        validation,
      );

      expect(result).to.eq(undefined);
    });

    it('should allow topic to be null in nested topic arrays', async () => {
      const result = validateParams(
        [
          [
            [null, '0x790673a87ac19773537b2553e1dc7c451f659e0f75d1b69a706ad42d25cbdb55'],
            ['0x790673a87ac19773537b2553e1dc7c451f659e0f75d1b69a706ad42d25cbdb56'],
          ],
        ],
        validation,
      );

      expect(result).to.eq(undefined);
    });

    it('should correctly validate nested topic arrays', async () => {
      expect(() =>
        validateParams(
          [
            [
              ['0x790673a87ac19773537b2553e1dc7c451f659e0f75d1b69a706ad42d25cbdb55'],
              ['0x790673a87ac19773537b2553e1dc7'],
            ],
          ],
          validation,
        ),
      ).to.throw(
        expectInvalidParam(
          0,
          topicsError,
          '[["0x790673a87ac19773537b2553e1dc7c451f659e0f75d1b69a706ad42d25cbdb55"],["0x790673a87ac19773537b2553e1dc7"]]',
        ),
      );
    });

    const topic = '0x790673a87ac19773537b2553e1dc7c451f659e0f75d1b69a706ad42d25cbdb55';

    it('throws an error if a topic is nested deeper than a list of topics', async () => {
      const threeLevels = [[[topic]]];
      const fourLevels = [null, [[[topic]]]];

      expect(() => validateParams([threeLevels], validation)).to.throw(
        expectInvalidParam(0, topicsError, JSON.stringify(threeLevels)),
      );
      expect(() => validateParams([fourLevels], validation)).to.throw(
        expectInvalidParam(0, topicsError, JSON.stringify(fourLevels)),
      );
    });

    it('does not throw an error on a mix of a topic, null and a list of topics', async () => {
      expect(validateParams([[topic, null, [topic, null]]], validation)).to.eq(undefined);
    });

    it(`does not throw an error on ${mainConstants.LOG_TOPICS_MAX_POSITIONS} positions`, async () => {
      const positions = Array(mainConstants.LOG_TOPICS_MAX_POSITIONS).fill(topic);

      expect(validateParams([positions], validation)).to.eq(undefined);
    });

    it(`throws an error on null-padded positions past ${mainConstants.LOG_TOPICS_MAX_POSITIONS}`, async () => {
      const positions = [...Array(mainConstants.LOG_TOPICS_MAX_POSITIONS).fill(null), topic];

      expect(() => validateParams([positions], validation)).to.throw(
        expectInvalidParam(0, topicsError, JSON.stringify(positions)),
      );
    });

    const maxSubTopics = mainConstants.LOG_TOPICS_MAX_POSITIONS + 1;

    withOverriddenEnvsInMochaTest({ ETH_GET_LOGS_SUB_TOPICS_LIMIT: maxSubTopics }, () => {
      it('applies the configured sub-topic limit per position', async () => {
        const positions = [Array(maxSubTopics + 1).fill(topic)];

        expect(validateParams([[Array(maxSubTopics).fill(topic)]], validation)).to.eq(undefined);
        expect(() => validateParams([positions], validation)).to.throw(
          expectInvalidParam(0, Constants.topicsError(maxSubTopics), JSON.stringify(positions)),
        );
      });
    });
  });

  describe('validates topicHash type correctly', async () => {
    const validation: Record<number, IParamValidation> = { 0: { type: 'topicHash', required: false } };

    it('throws an error if topic hash is smaller than 32bytes', async () => {
      expect(() => validateParams(['0xddf252ad1be2c89'], validation)).to.throw(
        expectInvalidParam(0, Constants.TOPIC_HASH_ERROR, '0xddf252ad1be2c89'),
      );
    });

    it('throws an error if topic hash is larger than 32bytes', async () => {
      expect(() =>
        validateParams(['0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3effffff'], validation),
      ).to.throw(
        expectInvalidParam(
          0,
          Constants.TOPIC_HASH_ERROR,
          '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3effffff',
        ),
      );
    });

    it('throws an error if topic hash is NOT 0x prefixed', async () => {
      expect(() =>
        validateParams(['ddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef'], validation),
      ).to.throw(
        expectInvalidParam(
          0,
          Constants.TOPIC_HASH_ERROR,
          'ddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef',
        ),
      );
    });

    it('throws an error if topic hash is other type', async () => {
      expect(() => validateParams(['string'], validation)).to.throw(
        expectInvalidParam(0, Constants.TOPIC_HASH_ERROR, 'string'),
      );
      expect(() => validateParams([123], validation)).to.throw(
        expectInvalidParam(0, Constants.TOPIC_HASH_ERROR, '123'),
      );
      expect(() => validateParams([[]], validation)).to.throw(expectInvalidParam(0, Constants.TOPIC_HASH_ERROR, ''));
      expect(() => validateParams([{}], validation)).to.throw(expectInvalidParam(0, Constants.TOPIC_HASH_ERROR, '{}'));
    });

    it('throws an error if topic hash is a list holding a valid hash', async () => {
      const hash = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';

      expect(() => validateParams([[hash]], validation)).to.throw(
        expectInvalidParam(0, Constants.TOPIC_HASH_ERROR, JSON.stringify([hash])),
      );
    });

    it('does not throw an error if topic hash is valid', async () => {
      const result = validateParams(['0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef'], validation);

      expect(result).to.eq(undefined);
    });
  });

  describe('validates Transaction Object type correctly', async () => {
    const validation: Record<number, IParamValidation> = { 0: { type: 'transaction', required: true } };
    const error = TYPES['transaction'].error;
    const name = 'TransactionObject';

    it('throws an error if the param is not an Object', async () => {
      expect(() => validateParams(['string'], validation)).to.throw(expectInvalidParam(0, error, 'string'));
      expect(() => validateParams([123], validation)).to.throw(expectInvalidParam(0, error, '123'));
      expect(() => validateParams([[]], validation)).to.throw(expectInvalidParam(0, error, ''));
      expect(() => validateParams([true], validation)).to.throw(expectInvalidParam(0, error, 'true'));
    });

    it('throws an error if the Transaction Object properties are the wrong type', async () => {
      expect(() => validateParams([{ from: '0x1234' }], validation)).to.throw(
        expectInvalidObject('from', Constants.ADDRESS_ERROR, name, '0x1234'),
      );
      expect(() => validateParams([{ to: '0x1234' }], validation)).to.throw(
        expectInvalidObject('to', Constants.ADDRESS_ERROR, name, '0x1234'),
      );
      expect(() => validateParams([{ gas: 123 }], validation)).to.throw(
        expectInvalidObject('gas', Constants.DEFAULT_HEX_ERROR, name, '123'),
      );
      expect(() => validateParams([{ gasPrice: 123 }], validation)).to.throw(
        expectInvalidObject('gasPrice', Constants.DEFAULT_HEX_ERROR, name, '123'),
      );
      expect(() => validateParams([{ maxPriorityFeePerGas: 123 }], validation)).to.throw(
        expectInvalidObject('maxPriorityFeePerGas', Constants.DEFAULT_HEX_ERROR, name, '123'),
      );
      expect(() => validateParams([{ maxFeePerGas: 123 }], validation)).to.throw(
        expectInvalidObject('maxFeePerGas', Constants.DEFAULT_HEX_ERROR, name, '123'),
      );
      expect(() => validateParams([{ value: '123456' }], validation)).to.throw(
        expectInvalidObject('value', Constants.DEFAULT_HEX_ERROR, name, '123456'),
      );
      expect(() => validateParams([{ data: '123456' }], validation)).to.throw(
        expectInvalidObject('data', Constants.EVEN_HEX_ERROR, name, '123456'),
      );
      expect(() => validateParams([{ data: '0x1234567' }], validation)).to.throw(
        expectInvalidObject('data', Constants.EVEN_HEX_ERROR, name, '0x1234567'),
      );
      expect(() => validateParams([{ input: '0x1234567' }], validation)).to.throw(
        expectInvalidObject('input', Constants.EVEN_HEX_ERROR, name, '0x1234567'),
      );
    });

    const quantityFields = ['gas', 'gasPrice', 'maxPriorityFeePerGas', 'maxFeePerGas', 'value', 'chainId', 'nonce'];
    for (const field of quantityFields) {
      it(`bounds the length of '${field}'`, async () => {
        const longest = `0x${'1'.padStart(64, '0')}`;
        const tooLong = `0x${'1'.padStart(65, '0')}`;

        expect(() => validateParams([{ [field]: longest }], validation)).to.not.throw();
        expect(() => validateParams([{ [field]: tooLong }], validation)).to.throw(
          expectInvalidObject(field, Constants.QUANTITY_LENGTH_ERROR, name, tooLong),
        );
      });
    }

    it("bounds the length of 'type'", async () => {
      expect(() => validateParams([{ type: '0x02' }], validation)).to.not.throw();
      expect(() => validateParams([{ type: '0x002' }], validation)).to.throw(
        expectInvalidObject('type', Constants.BYTE_ERROR, name, '0x002'),
      );
    });

    for (const field of ['data', 'input']) {
      it(`bounds '${field}' by CALL_DATA_SIZE_LIMIT without echoing it back`, async () => {
        const largest = `0x${'00'.repeat(mainConstants.CALL_DATA_SIZE_LIMIT)}`;

        expect(() => validateParams([{ [field]: '0x' }], validation)).to.not.throw();
        expect(() => validateParams([{ [field]: largest }], validation)).to.not.throw();
        expect(() => validateParams([{ [field]: `${largest}00` }], validation))
          .to.throw(`Invalid parameter '${field}' for ${name}: ${Constants.CALL_DATA_LENGTH_ERROR}`)
          .with.property('message')
          .with.length.below(2 * Constants.ERROR_VALUE_MAX_LENGTH);
      });
    }

    it('validates the entries of the accessList', async () => {
      const address = `0x${'11'.repeat(20)}`;
      const storageKey = `0x${'00'.repeat(32)}`;

      for (const accessList of [[], [{ address, storageKeys: [] }], [{ address, storageKeys: [storageKey] }]]) {
        expect(() => validateParams([{ accessList }], validation)).to.not.throw();
      }

      for (const entry of [
        null,
        'a'.repeat(100),
        {},
        { address },
        { address: '0x11', storageKeys: [] },
        { address, storageKeys: [`${storageKey}00`] },
        { address, storageKeys: [null] },
      ]) {
        expect(() => validateParams([{ accessList: [entry] }], validation)).to.throw(
          expectInvalidObject('accessList', TYPES.array.error, name, JSON.stringify([entry])),
        );
      }
    });
  });

  describe('validates quantity type correctly', async () => {
    const validation: Record<number, IParamValidation> = { 0: { type: 'quantity', required: true } };

    it('accepts up to 64 digits', async () => {
      for (const value of ['0x0', '0xA', '0x01', `0x${'f'.repeat(64)}`]) {
        expect(() => validateParams([value], validation)).to.not.throw();
      }
    });

    it('rejects a longer value', async () => {
      const value = `0x${'0'.repeat(64)}1`;
      expect(() => validateParams([value], validation)).to.throw(
        expectInvalidParam(0, Constants.QUANTITY_LENGTH_ERROR, value),
      );
    });

    it('rejects a value that is not hexadecimal', async () => {
      expect(() => validateParams(['08'], validation)).to.throw(
        expectInvalidParam(0, Constants.DEFAULT_HEX_ERROR, '08'),
      );
    });
  });

  describe('validates transactionHash type correctly', async () => {
    const validation: Record<number, IParamValidation> = { 0: { type: 'transactionHash', required: false } };

    it('throws an error if transactionHash is smaller than 32bytes', async () => {
      expect(() => validateParams(['0xdec54931fcfe'], validation)).to.throw(
        expectInvalidParam(0, Constants.TRANSACTION_HASH_ERROR, '0xdec54931fcfe'),
      );
    });

    it('throws an error if transactionHash is larger than 32bytes', async () => {
      expect(() =>
        validateParams(['0x790673a87ac19773537b2553e1dc7c451f659e0f75d1b69a706ad42d25cbdb555555'], validation),
      ).to.throw(
        expectInvalidParam(
          0,
          Constants.TRANSACTION_HASH_ERROR,
          '0x790673a87ac19773537b2553e1dc7c451f659e0f75d1b69a706ad42d25cbdb555555',
        ),
      );
    });

    it('throws an error if transactionHash is NOT 0x prefixed', async () => {
      expect(() =>
        validateParams(['790673a87ac19773537b2553e1dc7c451f659e0f75d1b69a706ad42d25cbdb55'], validation),
      ).to.throw(
        expectInvalidParam(
          0,
          Constants.TRANSACTION_HASH_ERROR,
          '790673a87ac19773537b2553e1dc7c451f659e0f75d1b69a706ad42d25cbdb55',
        ),
      );
    });

    it('throws an error if transactionHash is other type', async () => {
      expect(() => validateParams(['string'], validation)).to.throw(
        expectInvalidParam(0, Constants.TRANSACTION_HASH_ERROR, 'string'),
      );
      expect(() => validateParams([123], validation)).to.throw(
        expectInvalidParam(0, Constants.TRANSACTION_HASH_ERROR, '123'),
      );
      expect(() => validateParams([[]], validation)).to.throw(
        expectInvalidParam(0, Constants.TRANSACTION_HASH_ERROR, ''),
      );
      expect(() => validateParams([{}], validation)).to.throw(
        expectInvalidParam(0, Constants.TRANSACTION_HASH_ERROR, '{}'),
      );
    });

    it('does not throw an error if transactionHash is valid', async () => {
      const result = validateParams(['0x790673a87ac19773537b2553e1dc7c451f659e0f75d1b69a706ad42d25cbdb55'], validation);

      expect(result).to.eq(undefined);
    });
  });

  describe('validates hex64 type correctly', async () => {
    const validation: Record<number, IParamValidation> = { 0: { type: 'hex64', required: false } };

    it('accepts a full 32-byte (64 hex char) value', async () => {
      const valid = `0x${'a'.repeat(64)}`;
      expect(() => validateParams([valid], validation)).to.not.throw();
    });

    it('accepts a short value (leading zeros stripped)', async () => {
      expect(() => validateParams(['0x1'], validation)).to.not.throw();
    });

    it('throws when value exceeds 64 hex chars', async () => {
      const tooLong = `0x${'a'.repeat(65)}`;
      expect(() => validateParams([tooLong], validation)).to.throw(
        expectInvalidParam(0, Constants.HASH_ERROR, tooLong),
      );
    });

    it('throws when value is not 0x-prefixed', async () => {
      const noPrefix = 'a'.repeat(64);
      expect(() => validateParams([noPrefix], validation)).to.throw(
        expectInvalidParam(0, Constants.HASH_ERROR, noPrefix),
      );
    });

    it('throws when value contains non-hex characters', async () => {
      expect(() => validateParams(['0xnothex'], validation)).to.throw(
        expectInvalidParam(0, Constants.HASH_ERROR, '0xnothex'),
      );
    });
  });

  describe('validates yParityHex type correctly', async () => {
    const validation: Record<number, IParamValidation> = { 0: { type: 'yParityHex', required: false } };
    const yParityError = TYPES.yParityHex.error;

    it('accepts 0x0 (even parity)', async () => {
      expect(() => validateParams(['0x0'], validation)).to.not.throw();
    });

    it('accepts 0x1 (odd parity)', async () => {
      expect(() => validateParams(['0x1'], validation)).to.not.throw();
    });

    it('throws when value has more than 2 hex chars after 0x', async () => {
      expect(() => validateParams(['0x123'], validation)).to.throw(expectInvalidParam(0, yParityError, '0x123'));
    });

    it('throws when value is not 0x-prefixed', async () => {
      expect(() => validateParams(['1'], validation)).to.throw(expectInvalidParam(0, yParityError, '1'));
    });

    it('throws when value is a non-hex string', async () => {
      expect(() => validateParams(['notparity'], validation)).to.throw(
        expectInvalidParam(0, yParityError, 'notparity'),
      );
    });
  });

  describeTests('tracerType', {
    validCases: [Constants.TracerType.CallTracer, Constants.TracerType.OpcodeLogger],
    invalidCases: [
      {
        input: undefined,
        error: 'Missing value for required parameter 0',
      },
      {
        input: 'invalidType',
        error: expectInvalidParam(0, TYPES.tracerType.error, 'invalidType'),
      },
    ],
  });

  describeTests('callTracerConfig', {
    validCases: [{ onlyTopCall: true, unknownParam: true }, { onlyTopCall: true }, {}],
    invalidCases: [
      {
        input: { onlyTopCall: 'invalid' },
        error: expectInvalidParam("'onlyTopCall' for CallTracerConfig", TYPES.boolean.error, 'invalid'),
      },
    ],
  });

  describeTests('opcodeLoggerConfig', {
    validCases: [
      { enableMemory: true, disableStack: false, disableStorage: true, unknownParam: true },
      { enableMemory: true, disableStack: false, disableStorage: true },
      { enableMemory: true },
      { disableStack: false },
      { disableStorage: true },
      {},
    ],
    invalidCases: [
      {
        input: { enableMemory: 'invalid' },
        error: expectInvalidParam("'enableMemory' for OpcodeLoggerConfig", TYPES.boolean.error, 'invalid'),
      },
      {
        input: { disableStack: 'invalid' },
        error: expectInvalidParam("'disableStack' for OpcodeLoggerConfig", TYPES.boolean.error, 'invalid'),
      },
      {
        input: { disableStorage: 'invalid' },
        error: expectInvalidParam("'disableStorage' for OpcodeLoggerConfig", TYPES.boolean.error, 'invalid'),
      },
    ],
  });

  describeTests('tracerConfig', {
    validCases: [
      // OpcodeLoggerConfig
      { enableMemory: true, disableStack: false, disableStorage: true, unknownParam: true },
      { enableMemory: true, disableStack: false, disableStorage: true },
      { enableMemory: true },
      { disableStack: false },
      { disableStorage: true },
      // CallTracerConfig
      { onlyTopCall: true, unknownParam: true },
      { onlyTopCall: true },
      // Empty object
      {},
    ],
    invalidCases: [
      {
        input: { enableMemory: 'invalid' },
        error: expectInvalidParam("'enableMemory' for OpcodeLoggerConfig", TYPES.boolean.error, 'invalid'),
      },
      {
        input: { disableStack: 'invalid' },
        error: expectInvalidParam("'disableStack' for OpcodeLoggerConfig", TYPES.boolean.error, 'invalid'),
      },
      {
        input: { disableStorage: 'invalid' },
        error: expectInvalidParam("'disableStorage' for OpcodeLoggerConfig", TYPES.boolean.error, 'invalid'),
      },
      {
        input: { onlyTopCall: 'invalid' },
        error: expectInvalidParam("'onlyTopCall' for CallTracerConfig", TYPES.boolean.error, 'invalid'),
      },
    ],
  });

  describeTests('tracerConfigWrapper', {
    validCases: [
      // CallTracerConfig
      { tracer: Constants.TracerType.CallTracer, tracerConfig: { onlyTopCall: true }, unknownParam: true },
      { tracer: Constants.TracerType.CallTracer, tracerConfig: { onlyTopCall: true } },
      { tracer: Constants.TracerType.CallTracer, tracerConfig: {} },
      { tracer: Constants.TracerType.CallTracer },
      { tracerConfig: { onlyTopCall: true } },
      // OpcodeLoggerConfig
      {
        tracer: Constants.TracerType.OpcodeLogger,
        tracerConfig: { enableMemory: true, disableStack: false, disableStorage: true, unknownParam: true },
      },
      {
        tracer: Constants.TracerType.OpcodeLogger,
        tracerConfig: { enableMemory: true, disableStack: false, disableStorage: true },
      },
      { tracer: Constants.TracerType.OpcodeLogger, tracerConfig: { enableMemory: true } },
      { tracer: Constants.TracerType.OpcodeLogger, tracerConfig: { disableStack: false } },
      { tracer: Constants.TracerType.OpcodeLogger, tracerConfig: { disableStorage: true } },
      { tracer: Constants.TracerType.OpcodeLogger, tracerConfig: {} },
      { tracer: Constants.TracerType.OpcodeLogger },
      { tracerConfig: { enableMemory: true, disableStack: false, disableStorage: true } },
      // Top level opcodeLogger config without explicit tracer (defaults to opcodeLogger)
      { enableMemory: true, disableStack: false, disableStorage: true },
      { enableMemory: true },
      { disableStack: false },
      { disableStorage: true },
      { fullStorage: false }, // Non-standard but accepted for Remix compatibility
      { enableMemory: true, disableStack: false, disableStorage: true, fullStorage: false },
      // Empty object
      {},
    ],
    invalidCases: [
      {
        input: { tracer: 'invalid', tracerConfig: {} },
        error: expectInvalidParam("'tracer' for TracerConfigWrapper", TYPES.tracerType.error, 'invalid'),
      },
      // Config properties with explicit tracer (not allowed in simplified model)
      {
        input: { tracer: Constants.TracerType.CallTracer, enableMemory: true },
        error: expectInvalidParam(
          1,
          "Cannot specify tracer config properties at top level when 'tracer' is explicitly set for TracerConfigWrapper",
        ),
      },
      {
        input: { tracer: Constants.TracerType.CallTracer, disableStack: false },
        error: expectInvalidParam(
          1,
          "Cannot specify tracer config properties at top level when 'tracer' is explicitly set for TracerConfigWrapper",
        ),
      },
      // Both top-level and nested config
      {
        input: { enableMemory: true, tracerConfig: { disableStack: false } },
        error: expectInvalidParam(
          1,
          "Cannot specify tracer config properties both at top level and in 'tracerConfig' for TracerConfigWrapper",
        ),
      },
      // Top-level config with explicit tracer (not allowed)
      {
        input: { tracer: Constants.TracerType.OpcodeLogger, enableMemory: true },
        error: expectInvalidParam(
          1,
          "Cannot specify tracer config properties at top level when 'tracer' is explicitly set for TracerConfigWrapper",
        ),
      },
      {
        input: { tracer: Constants.TracerType.CallTracer, tracerConfig: { onlyTopCall: 'invalid' } },
        error: expectInvalidParam(
          "'tracerConfig' for TracerConfigWrapper",
          TYPES.tracerConfig.error,
          JSON.stringify({ onlyTopCall: 'invalid' }),
        ),
      },
      {
        input: { tracer: Constants.TracerType.OpcodeLogger, tracerConfig: { enableMemory: 'invalid' } },
        error: expectInvalidParam(
          "'tracerConfig' for TracerConfigWrapper",
          TYPES.tracerConfig.error,
          JSON.stringify({ enableMemory: 'invalid' }),
        ),
      },
      {
        input: { tracer: Constants.TracerType.OpcodeLogger, tracerConfig: { disableStack: 'invalid' } },
        error: expectInvalidParam(
          "'tracerConfig' for TracerConfigWrapper",
          TYPES.tracerConfig.error,
          JSON.stringify({ disableStack: 'invalid' }),
        ),
      },
      {
        input: { tracer: Constants.TracerType.OpcodeLogger, tracerConfig: { disableStorage: 'invalid' } },
        error: expectInvalidParam(
          "'tracerConfig' for TracerConfigWrapper",
          TYPES.tracerConfig.error,
          JSON.stringify({ disableStorage: 'invalid' }),
        ),
      },
    ],
  });

  describe('tracerConfigWrapper accepts unknown top-level params', async () => {
    const validation: Record<number, IParamValidation> = { 0: { type: 'tracerConfigWrapper', required: true } };

    it('does not throw when Geth-style top-level timeout is provided with tracer', async () => {
      expect(() =>
        validateParams([{ tracer: Constants.TracerType.CallTracer, timeout: '5s' }], validation),
      ).to.not.throw();
    });

    it('does not throw when timeout is provided alongside tracerConfig', async () => {
      expect(() =>
        validateParams(
          [{ tracer: Constants.TracerType.CallTracer, tracerConfig: { onlyTopCall: true }, timeout: '5s' }],
          validation,
        ),
      ).to.not.throw();
    });

    it('does not throw for other unknown top-level params (reexec, disableReturnData)', async () => {
      expect(() =>
        validateParams([{ tracer: Constants.TracerType.CallTracer, reexec: 128, disableReturnData: true }], validation),
      ).to.not.throw();
    });
  });

  describe('validates prestateTracer config in tracerConfigWrapper', async () => {
    const validation: Record<number, IParamValidation> = { 0: { type: 'tracerConfigWrapper', required: true } };
    const prestateTracer = Constants.TracerType.PrestateTracer;
    const prestateOnlyError = expectInvalidParam(
      1,
      'prestateTracer config properties for TracerConfigWrapper are only valid when tracer=prestateTracer',
    );

    const validate = (param: unknown) => (): void => validateParams([param], validation);

    it('accepts each prestateTracer option', async () => {
      expect(validate({ tracer: prestateTracer, tracerConfig: { disableCode: true } })).to.not.throw();
      expect(validate({ tracer: prestateTracer, tracerConfig: { disableStorage: true } })).to.not.throw();
      expect(validate({ tracer: prestateTracer, tracerConfig: { includeEmpty: true } })).to.not.throw();
    });

    it('accepts all prestateTracer options together', async () => {
      const tracerConfig = { disableCode: true, disableStorage: false, includeEmpty: true };

      expect(validate({ tracer: prestateTracer, tracerConfig })).to.not.throw();
    });

    it('accepts onlyTopCall for prestateTracer', async () => {
      expect(validate({ tracer: prestateTracer, tracerConfig: { onlyTopCall: true } })).to.not.throw();
      expect(
        validate({ tracer: prestateTracer, tracerConfig: { onlyTopCall: true, disableCode: true } }),
      ).to.not.throw();
    });

    it('still accepts disableStorage for opcodeLogger', async () => {
      const tracer = Constants.TracerType.OpcodeLogger;

      expect(validate({ tracer, tracerConfig: { disableStorage: true } })).to.not.throw();
    });

    it('rejects prestateTracer-only options for callTracer', async () => {
      const tracer = Constants.TracerType.CallTracer;

      expect(validate({ tracer, tracerConfig: { disableCode: true } })).to.throw(prestateOnlyError);
      expect(validate({ tracer, tracerConfig: { includeEmpty: true } })).to.throw(prestateOnlyError);
    });

    it('rejects prestateTracer-only options for opcodeLogger', async () => {
      const tracer = Constants.TracerType.OpcodeLogger;

      expect(validate({ tracer, tracerConfig: { disableCode: true } })).to.throw(prestateOnlyError);
      expect(validate({ tracer, tracerConfig: { includeEmpty: true } })).to.throw(prestateOnlyError);
    });

    it('rejects prestateTracer-only options without an explicit tracer', async () => {
      expect(validate({ tracerConfig: { disableCode: true } })).to.throw(prestateOnlyError);
    });

    it('names both tracers when disableStorage is used with callTracer', async () => {
      const tracer = Constants.TracerType.CallTracer;
      const error = expectInvalidParam(
        1,
        'opcodeLogger/prestateTracer config properties for TracerConfigWrapper are only valid when tracer=opcodeLogger or tracer=prestateTracer',
      );

      expect(validate({ tracer, tracerConfig: { disableStorage: true } })).to.throw(error);
    });

    it('rejects opcodeLogger-only options for prestateTracer', async () => {
      const error = expectInvalidParam(
        1,
        'opcodeLogger config properties for TracerConfigWrapper are only valid when tracer=opcodeLogger',
      );

      expect(validate({ tracer: prestateTracer, tracerConfig: { enableMemory: true } })).to.throw(error);
    });

    it('accepts diffMode for prestateTracer', async () => {
      expect(validate({ tracer: prestateTracer, tracerConfig: { diffMode: true } })).to.not.throw();
      expect(validate({ tracer: prestateTracer, tracerConfig: { diffMode: false } })).to.not.throw();
    });

    it('accepts diffMode together with the other prestateTracer options', async () => {
      const tracerConfig = { diffMode: true, disableCode: true, disableStorage: true, includeEmpty: true };

      expect(validate({ tracer: prestateTracer, tracerConfig })).to.not.throw();
    });

    it('rejects diffMode for callTracer and opcodeLogger', async () => {
      const tracerConfig = { diffMode: true };

      expect(validate({ tracer: Constants.TracerType.CallTracer, tracerConfig })).to.throw(prestateOnlyError);
      expect(validate({ tracer: Constants.TracerType.OpcodeLogger, tracerConfig })).to.throw(prestateOnlyError);
    });

    it('rejects non-boolean prestateTracer options', async () => {
      const invalidConfigs = [
        { disableCode: 'yes' },
        { includeEmpty: 1 },
        { onlyTopCall: true, includeEmpty: 'yes' },
        { diffMode: 'yes' },
        { disableCode: true, diffMode: 1 },
      ];

      for (const tracerConfig of invalidConfigs) {
        const error = expectInvalidParam(
          "'tracerConfig' for TracerConfigWrapper",
          TYPES.tracerConfig.error,
          JSON.stringify(tracerConfig),
        );

        expect(validate({ tracer: prestateTracer, tracerConfig })).to.throw(error);
      }
    });
  });

  describe('Other error cases', async () => {
    it('throws an error if validation type is wrong', async () => {
      const validation = { 0: { type: 'wrongType' } } as unknown as Record<number, IParamValidation>;

      expect(() => validateParams(['0x4422E9088662'], validation)).to.throw(
        "Error invoking RPC: Missing or unsupported param type 'wrongType'",
      );
    });

    it('throws an error if validation type is missing', async () => {
      const validation = { 0: { type: undefined } } as unknown as Record<number, IParamValidation>;

      expect(() => validateParams(['0x4422E9088662'], validation)).to.throw(
        "Error invoking RPC: Missing or unsupported param type 'undefined'",
      );
    });

    it('throws an error if passed params are more than defined validations', async () => {
      const validation: Record<number, IParamValidation> = { 0: { type: 'boolean', required: false } };

      expect(() => validateParams(['true', null], validation)).to.throw('Invalid params');
    });

    it('throws an error if validation type is unknown', async () => {
      const validation = { 0: { type: 'unknownType' } } as unknown as Record<number, IParamValidation>;

      expect(() => validateParams(['0x4422E9088662'], validation)).to.throw(
        "Error invoking RPC: Missing or unsupported param type 'unknownType'",
      );
    });

    it('throws an error if Filter Object param contains unexpected param', async () => {
      const validation: Record<number, IParamValidation> = { 0: { type: 'filter', required: false } };

      expect(() => validateParams([{ formBlock: '0x1' }], validation)).to.throw(
        expectUnknownParam('formBlock', 'FilterObject', 'Unknown parameter'),
      );
    });

    it('does NOT throw an error if Transaction Object param contains unexpected param', async () => {
      const validation: Record<number, IParamValidation> = { 0: { type: 'transaction', required: false } };

      expect(() => validateParams([{ form: '0x1' }], validation)).to.not.throw;
    });

    it('deletes unknown properties of Transaction Object param', async () => {
      const transactionParam = { form: '0x1' };
      const validation: Record<number, IParamValidation> = { 0: { type: 'transaction', required: false } };

      validateParams([transactionParam], validation);
      expect(transactionParam).not.to.haveOwnProperty('form');
    });

    it('preserves authorizationList through Transaction Object param validation', async () => {
      const authEntry = {
        chainId: '0x12a',
        nonce: '0x5',
        address: '0x0000000000000000000000000000000000000167',
        yParity: '0x0',
        r: '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
        s: '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
      };
      const transactionParam = {
        to: '0x0000000000000000000000000000000000000167',
        authorizationList: [authEntry],
      };
      const validation: Record<number, IParamValidation> = { 0: { type: 'transaction', required: false } };

      validateParams([transactionParam], validation);

      expect(transactionParam).to.haveOwnProperty('authorizationList');
      expect(transactionParam.authorizationList).to.be.an('array').with.lengthOf(1);
      expect(transactionParam.authorizationList[0]).to.deep.equal(authEntry);
    });
  });

  describe('validates authorizationList in Transaction Object', async () => {
    const validation: Record<number, IParamValidation> = { 0: { type: 'transaction', required: false } };
    const arrayError = TYPES.array.error;
    const name = 'TransactionObject';

    const validEntry = {
      chainId: '0x12a',
      nonce: '0x5',
      address: '0x0000000000000000000000000000000000000167',
      yParity: '0x0',
      r: '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      s: '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
    };

    it('does not throw for a valid authorizationList entry', () => {
      expect(() => validateParams([{ authorizationList: [validEntry] }], validation)).to.not.throw();
    });

    it('does not throw for an empty authorizationList', () => {
      expect(() => validateParams([{ authorizationList: [] }], validation)).to.not.throw();
    });

    it('preserves additional properties on entries', () => {
      const entryWithExtra = { ...validEntry, extra: 'allowed' };
      const tx = { authorizationList: [entryWithExtra] };
      validateParams([tx], validation);
      expect(tx.authorizationList[0]).to.haveOwnProperty('extra', 'allowed');
    });

    it('throws when authorizationList is not an array', () => {
      expect(() => validateParams([{ authorizationList: 'not-an-array' }], validation)).to.throw(
        expectInvalidObject('authorizationList', arrayError, name, 'not-an-array'),
      );
    });

    it('throws when entry is missing required field: address', () => {
      const { address: _a, ...entryWithoutAddress } = validEntry;
      expect(() => validateParams([{ authorizationList: [entryWithoutAddress] }], validation)).to.throw(
        `Invalid parameter 'authorizationList' for ${name}`,
      );
    });

    it('throws when entry is missing required field: chainId', () => {
      const { chainId: _c, ...entryWithoutChainId } = validEntry;
      expect(() => validateParams([{ authorizationList: [entryWithoutChainId] }], validation)).to.throw(
        `Invalid parameter 'authorizationList' for ${name}`,
      );
    });

    it('throws when entry is missing required field: nonce', () => {
      const { nonce: _n, ...entryWithoutNonce } = validEntry;
      expect(() => validateParams([{ authorizationList: [entryWithoutNonce] }], validation)).to.throw(
        `Invalid parameter 'authorizationList' for ${name}`,
      );
    });

    it('throws when entry is missing required field: r', () => {
      const { r: _r, ...entryWithoutR } = validEntry;
      expect(() => validateParams([{ authorizationList: [entryWithoutR] }], validation)).to.throw(
        `Invalid parameter 'authorizationList' for ${name}`,
      );
    });

    it('throws when entry is missing required field: s', () => {
      const { s: _s, ...entryWithoutS } = validEntry;
      expect(() => validateParams([{ authorizationList: [entryWithoutS] }], validation)).to.throw(
        `Invalid parameter 'authorizationList' for ${name}`,
      );
    });

    it('throws when entry is missing required field: yParity', () => {
      const { yParity: _y, ...entryWithoutYParity } = validEntry;
      expect(() => validateParams([{ authorizationList: [entryWithoutYParity] }], validation)).to.throw(
        `Invalid parameter 'authorizationList' for ${name}`,
      );
    });

    it('throws when entry has invalid address', () => {
      expect(() =>
        validateParams([{ authorizationList: [{ ...validEntry, address: '0x1234' }] }], validation),
      ).to.throw(`Invalid parameter 'authorizationList' for ${name}`);
    });

    it('throws when entry has invalid chainId', () => {
      expect(() =>
        validateParams([{ authorizationList: [{ ...validEntry, chainId: 'not-hex' }] }], validation),
      ).to.throw(`Invalid parameter 'authorizationList' for ${name}`);
    });

    it('throws when entry has invalid r (too long)', () => {
      const rTooLong = `0x${'a'.repeat(65)}`;
      expect(() => validateParams([{ authorizationList: [{ ...validEntry, r: rTooLong }] }], validation)).to.throw(
        `Invalid parameter 'authorizationList' for ${name}`,
      );
    });

    it('throws when entry has invalid r (non-hex)', () => {
      expect(() => validateParams([{ authorizationList: [{ ...validEntry, r: 'not-hex' }] }], validation)).to.throw(
        `Invalid parameter 'authorizationList' for ${name}`,
      );
    });

    it('throws when entry has invalid s (too long)', () => {
      const sTooLong = `0x${'b'.repeat(65)}`;
      expect(() => validateParams([{ authorizationList: [{ ...validEntry, s: sTooLong }] }], validation)).to.throw(
        `Invalid parameter 'authorizationList' for ${name}`,
      );
    });

    it('throws when entry has invalid nonce', () => {
      expect(() => validateParams([{ authorizationList: [{ ...validEntry, nonce: 'not-hex' }] }], validation)).to.throw(
        `Invalid parameter 'authorizationList' for ${name}`,
      );
    });

    it('throws when entry has invalid yParity', () => {
      expect(() => validateParams([{ authorizationList: [{ ...validEntry, yParity: '0x123' }] }], validation)).to.throw(
        `Invalid parameter 'authorizationList' for ${name}`,
      );
    });
  });

  describe('validates validateObject with transaction object', async () => {
    const transactionFilterObject = {
      from: '0xdd94180d1c8e069fc7e6760d5bf7dee477fe617b',
      gasPrice: '0x0',
      value: '0x0',
      data: null,
    };

    it('returns true when transaction data is null and is nullable is true', async () => {
      const result = validateObject(transactionFilterObject, {
        ...OBJECTS_VALIDATIONS.transaction,
        properties: {
          ...OBJECTS_VALIDATIONS.transaction.properties,
          data: {
            type: 'hex',
            nullable: true,
          },
        },
      });

      expect(result).to.be.true;
    });

    it('throws an error if Transaction Object data param is null and isNullable is false', async () => {
      expect(() =>
        validateObject(transactionFilterObject, {
          ...OBJECTS_VALIDATIONS.transaction,
          properties: {
            ...OBJECTS_VALIDATIONS.transaction.properties,
            data: {
              type: 'hex',
              nullable: false,
            },
          },
        }),
      ).to.throw(expectInvalidObject('data', 'Expected 0x prefixed hexadecimal value', 'TransactionObject', 'null'));
    });
  });

  describe('validates isValidAndNonNullableParam', async () => {
    it('returns false if transaction data is undefined and isnullable is true', async () => {
      expect(isValidAndNonNullableParam(undefined, true)).to.be.false;
    });

    it('returns false if transaction data is undefined and isnullable is false', async () => {
      expect(isValidAndNonNullableParam(undefined, false)).to.be.false;
    });

    it('returns false if transaction data is null and isnullable is true', async () => {
      expect(isValidAndNonNullableParam(null, true)).to.be.false;
    });

    it('returns false if transaction data is null and isnullable is false', async () => {
      expect(isValidAndNonNullableParam(null, false)).to.be.true;
    });

    it('returns false if transaction data is a valid 0x value and isnullable is false', async () => {
      expect(isValidAndNonNullableParam('0x', false)).to.be.true;
    });

    it('returns false if transaction data is a valid 0x value and isnullable is true', async () => {
      expect(isValidAndNonNullableParam('0x', true)).to.be.true;
    });
  });

  describe('validates ethSubscribeLogsParams Object type correctly', async () => {
    it("throws an error if 'address' is null", async () => {
      expect(() => {
        validateSchema(OBJECTS_VALIDATIONS.ethSubscribeLogsParams, { address: null });
      }).to.throw(
        `Invalid parameter 'address' for EthSubscribeLogsParamsObject: Expected 0x prefixed string representing the address (20 bytes) or an array of addresses, value: null`,
      );
    });

    it("throws an error if 'topics' values are not 0x prefixed", async () => {
      expect(() => {
        validateSchema(OBJECTS_VALIDATIONS.ethSubscribeLogsParams, {
          address: '0xea4168c4cbb733ec22dea4a4bfc5f74b6fe27816',
          topics: ['NotHEX'],
        });
      }).to.throw(
        `Invalid parameter 'topics' for EthSubscribeLogsParamsObject: ${Constants.topicsError(ConfigService.get('ETH_GET_LOGS_SUB_TOPICS_LIMIT'))}, value: ["NotHEX"]`,
      );
    });

    it("throws an error if 'topics' values are null", async () => {
      expect(() => {
        validateSchema(OBJECTS_VALIDATIONS.ethSubscribeLogsParams, {
          address: '0xea4168c4cbb733ec22dea4a4bfc5f74b6fe27816',
          topics: null,
        });
      }).to.throw(
        `Invalid parameter 'topics' for EthSubscribeLogsParamsObject: ${Constants.topicsError(ConfigService.get('ETH_GET_LOGS_SUB_TOPICS_LIMIT'))}, value: null`,
      );
    });

    it("does not throw an error if 'topics' values are 0x prefixed and 32 bytes", async () => {
      let errorOccurred = false;
      try {
        validateSchema(OBJECTS_VALIDATIONS.ethSubscribeLogsParams, {
          address: '0xea4168c4cbb733ec22dea4a4bfc5f74b6fe27816',
          topics: [
            '0xd78a0cb8bb633d06981248b816e7bd33c2a35a6089241d099fa519e361cab902',
            '0xd78a0cb8bb633d06981248b816e7bd33c2a35a6089241d099fa519e361cab902',
          ],
        });
      } catch {
        errorOccurred = true;
      }

      expect(errorOccurred).to.be.eq(false);
    });

    it("does not throw an error if 'topics' value is empty array", async () => {
      let errorOccurred = false;
      try {
        validateSchema(OBJECTS_VALIDATIONS.ethSubscribeLogsParams, {
          address: '0xea4168c4cbb733ec22dea4a4bfc5f74b6fe27816',
          topics: [],
        });
      } catch {
        errorOccurred = true;
      }

      expect(errorOccurred).to.be.eq(false);
    });

    it("does not throw an error if 'address' is valid and topics is undefined", async () => {
      let errorOccurred = false;
      try {
        validateSchema(OBJECTS_VALIDATIONS.ethSubscribeLogsParams, {
          address: '0xea4168c4cbb733ec22dea4a4bfc5f74b6fe27816',
          topics: undefined,
        });
      } catch {
        errorOccurred = true;
      }

      expect(errorOccurred).to.be.eq(false);
    });

    it("does not throw an error if 'address' is valid and topics is missing", async () => {
      let errorOccurred = false;
      try {
        validateSchema(OBJECTS_VALIDATIONS.ethSubscribeLogsParams, {
          address: '0xea4168c4cbb733ec22dea4a4bfc5f74b6fe27816',
        });
      } catch {
        errorOccurred = true;
      }

      expect(errorOccurred).to.be.eq(false);
    });

    it("does not throw an error if 'address' is valid array and topics is missing", async () => {
      let errorOccurred = false;
      try {
        validateSchema(OBJECTS_VALIDATIONS.ethSubscribeLogsParams, {
          address: ['0xea4168c4cbb733ec22dea4a4bfc5f74b6fe27816', '0xea4168c4cbb733ec22dea4a4bfc5f74b6fe27816'],
        });
      } catch {
        errorOccurred = true;
      }

      expect(errorOccurred).to.be.eq(false);
    });

    it("does not throw an error if 'address' is valid array and topics is valid array", async () => {
      let errorOccurred = false;
      try {
        validateSchema(OBJECTS_VALIDATIONS.ethSubscribeLogsParams, {
          address: ['0xea4168c4cbb733ec22dea4a4bfc5f74b6fe27816', '0xea4168c4cbb733ec22dea4a4bfc5f74b6fe27816'],
          topics: [
            '0xd78a0cb8bb633d06981248b816e7bd33c2a35a6089241d099fa519e361cab902',
            '0xd78a0cb8bb633d06981248b816e7bd33c2a35a6089241d099fa519e361cab902',
            '0xd78a0cb8bb633d06981248b816e7bd33c2a35a6089241d099fa519e361cab902',
          ],
        });
      } catch {
        errorOccurred = true;
      }

      expect(errorOccurred).to.be.eq(false);
    });
  });

  describe('validates tracerConfig type correctly', () => {
    it('returns true for an empty object', () => {
      expect(TYPES.tracerConfig.test({})).to.be.true;
    });

    it('returns true for a valid call tracer config', () => {
      expect(TYPES.tracerConfig.test({ onlyTopCall: true })).to.be.true;
      expect(TYPES.tracerConfig.test({ onlyTopCall: false })).to.be.true;
    });

    it('returns true for a valid opcode logger config', () => {
      expect(TYPES.tracerConfig.test({ disableMemory: true })).to.be.true;
      expect(TYPES.tracerConfig.test({ disableStack: true })).to.be.true;
      expect(TYPES.tracerConfig.test({ disableStorage: true })).to.be.true;
    });

    it('returns true for a valid prestate tracer config', () => {
      expect(TYPES.tracerConfig.test({ disableCode: true })).to.be.true;
      expect(TYPES.tracerConfig.test({ includeEmpty: false })).to.be.true;
      expect(TYPES.tracerConfig.test({ diffMode: true })).to.be.true;
    });

    it('returns false for an invalid config', () => {
      expect(TYPES.tracerConfig.test({ invalidKey: true })).to.be.false;
      expect(() => TYPES.tracerConfig.test({ onlyTopCall: 'true' })).to.throw(
        expectInvalidParam("'onlyTopCall' for CallTracerConfig", TYPES.boolean.error, 'true'),
      );
      expect(() => TYPES.tracerConfig.test({ disableMemory: 'true' })).to.throw(
        expectInvalidParam("'disableMemory' for OpcodeLoggerConfig", TYPES.boolean.error, 'true'),
      );
    });

    it('returns false for non-object values', () => {
      const testNonObject = (param: unknown): boolean =>
        TYPES.tracerConfig.test(param as Parameters<typeof TYPES.tracerConfig.test>[0]);

      expect(testNonObject(null)).to.be.false;
      expect(testNonObject(undefined)).to.be.false;
      expect(testNonObject(123)).to.be.false;
      expect(testNonObject('string')).to.be.false;
    });
  });

  function describeTests(
    type: IParamValidation['type'],
    tests: { validCases: unknown[]; invalidCases: { input: unknown; error: string }[] },
  ): void {
    describe(`validates ${type} correctly`, async () => {
      const validation: Record<number, IParamValidation> = { 0: { type, required: true } };

      tests.invalidCases.forEach(({ input, error }) => {
        it(`throws an error for input: ${JSON.stringify(input)}`, async () => {
          expect(() => validateParams([input], validation)).to.throw(error);
        });
      });

      tests.validCases.forEach((input) => {
        it(`does not throw an error for input: ${JSON.stringify(input)}`, async () => {
          expect(() => validateParams([input], validation)).to.not.throw;
        });
      });
    });
  }

  describe('validates blockParams type correctly', async () => {
    const validation: Record<number, IParamValidation> = { 0: { type: 'blockParams', required: false } };

    it('throws an error for an invalid block tag', async () => {
      expect(() => validateParams(['newest'], validation)).to.throw(
        expectInvalidParam(0, Constants.BLOCK_PARAMS_ERROR, 'newest'),
      );
    });

    it('throws an error for a non-hex block number', async () => {
      expect(() => validateParams(['123'], validation)).to.throw(
        expectInvalidParam(0, Constants.BLOCK_PARAMS_ERROR, '123'),
      );
    });

    it('throws an error for a hex string that is neither a valid block number nor a 32-byte hash', async () => {
      const notHashNotNumber = '0x' + 'a'.repeat(63);
      expect(() => validateParams([notHashNotNumber], validation)).to.throw(
        expectInvalidParam(0, Constants.BLOCK_PARAMS_ERROR, notHashNotNumber),
      );
    });

    it('does not throw for valid block tags', async () => {
      for (const tag of ['latest', 'earliest', 'pending', 'finalized', 'safe']) {
        const result = validateParams([tag], validation);
        expect(result).to.eq(undefined);
      }
    });

    it('does not throw for a valid hex block number', async () => {
      const result = validateParams(['0x1'], validation);
      expect(result).to.eq(undefined);
    });

    it('does not throw for a valid 32-byte block hash string', async () => {
      const result = validateParams(['0x' + 'a'.repeat(64)], validation);
      expect(result).to.eq(undefined);
    });

    describe('EIP-1898 block objects', async () => {
      const blockHash = '0x' + 'a'.repeat(64);

      [
        { blockNumber: '0x1' },
        { blockNumber: '0x0' },
        ...['latest', 'earliest', 'pending', 'finalized', 'safe'].map((tag) => ({ blockNumber: tag })),
        { blockHash },
        { blockHash, requireCanonical: true },
        { blockHash, requireCanonical: false },
      ].forEach((blockParam) => {
        it(`does not throw for ${JSON.stringify(blockParam)}`, async () => {
          expect(validateParams([blockParam], validation)).to.eq(undefined);
        });
      });

      [
        { name: 'an empty object', input: {}, reason: Constants.BLOCK_PARAM_OBJECT_NEITHER_ERROR },
        {
          name: 'both blockHash and blockNumber',
          input: { blockHash, blockNumber: '0x1' },
          reason: Constants.BLOCK_PARAM_OBJECT_BOTH_ERROR,
        },
        {
          name: 'requireCanonical with blockNumber',
          input: { blockNumber: '0x1', requireCanonical: true },
          reason: Constants.BLOCK_PARAM_OBJECT_REQUIRE_CANONICAL_ERROR,
        },
        {
          name: 'only requireCanonical',
          input: { requireCanonical: true },
          reason: Constants.BLOCK_PARAM_OBJECT_NEITHER_ERROR,
        },
        {
          name: 'an unknown key',
          input: { blockHash, foo: 'bar' },
          reason: Constants.BLOCK_PARAM_OBJECT_UNKNOWN_KEY_ERROR('foo'),
        },
        {
          name: 'a null blockHash',
          input: { blockHash: null },
          reason: `'blockHash' in EIP-1898 block object: ${Constants.BLOCK_HASH_ERROR}`,
        },
        {
          name: 'a blockHash that is not 32 bytes',
          input: { blockHash: '0x1234' },
          reason: `'blockHash' in EIP-1898 block object: ${Constants.BLOCK_HASH_ERROR}`,
        },
        {
          name: 'a blockHash wrapped in an array',
          input: { blockHash: [blockHash] },
          reason: `'blockHash' in EIP-1898 block object: ${Constants.BLOCK_HASH_ERROR}`,
        },
        {
          name: 'a null blockNumber',
          input: { blockNumber: null },
          reason: `'blockNumber' in EIP-1898 block object: ${Constants.BLOCK_NUMBER_ERROR}`,
        },
        {
          name: 'a non-hex blockNumber',
          input: { blockNumber: '123' },
          reason: `'blockNumber' in EIP-1898 block object: ${Constants.BLOCK_NUMBER_ERROR}`,
        },
        {
          name: 'a non-boolean requireCanonical',
          input: { blockHash, requireCanonical: 'yes' },
          reason: `'requireCanonical' in EIP-1898 block object: Expected boolean type`,
        },
      ].forEach(({ name, input, reason }) => {
        it(`throws an error naming the broken rule for ${name}`, async () => {
          expect(() => validateParams([input], validation)).to.throw(
            expectInvalidParam(0, reason, JSON.stringify(input)),
          );
        });
      });

      it('reports the index of the block parameter it sits at', async () => {
        const atIndexTwo: Record<number, IParamValidation> = {
          0: { type: 'address', required: true },
          1: { type: 'hex64', required: true },
          2: { type: 'blockParams', required: true },
        };
        const address = '0x' + '1'.repeat(40);

        expect(() => validateParams([address, '0x0', {}], atIndexTwo)).to.throw(
          expectInvalidParam(2, Constants.BLOCK_PARAM_OBJECT_NEITHER_ERROR, '{}'),
        );
      });

      it('rejects an array instead of coercing it to a string', async () => {
        expect(() => validateParams([['0x1']], validation)).to.throw(
          expectInvalidParam(0, Constants.BLOCK_PARAMS_ERROR, '["0x1"]'),
        );
      });
    });
  });

  describe('error messages', async () => {
    it('never duplicate "Expected" in the hash errors', async () => {
      for (const message of [
        Constants.BLOCK_HASH_ERROR,
        Constants.TRANSACTION_HASH_ERROR,
        Constants.TOPIC_HASH_ERROR,
        Constants.BLOCK_PARAMS_ERROR,
      ]) {
        expect(message).to.not.contain('Expected Expected');
      }
    });

    it('print an object value as JSON when no alternative type matches', async () => {
      const validation: Record<number, IParamValidation> = {
        0: { type: ['blockNumber', 'blockHash'], required: true },
      };

      expect(() => validateParams([{ blockNumber: '0x1' }], validation)).to.throw(
        `The value passed is not valid: {"blockNumber":"0x1"}.`,
      );
    });
  });

  describe('validates blockOverride type correctly', async () => {
    const validation: Record<number, IParamValidation> = { 0: { type: 'blockOverride', required: false } };

    it('throws an error naming block overrides', async () => {
      expect(() => validateParams([{ number: '0x1' }], validation)).to.throw(
        expectInvalidParam(0, 'Block overrides are not supported', '{"number":"0x1"}'),
      );
    });

    it('does not throw when the parameter is absent', async () => {
      expect(validateParams([], validation)).to.eq(undefined);
    });
  });
});
