// SPDX-License-Identifier: Apache-2.0

import { TracerType } from '../constants';
import { predefined } from '../errors/JsonRpcError';
import type { TYPES } from './types';
import { validateObject } from './utils';

export type IObjectSchema = {
  name: string;
  properties: {
    [prop: string]: IObjectParamSchema;
  };
  failOnEmpty?: boolean;
  failOnUnexpectedParams?: boolean;
  deleteUnknownProperties?: boolean;
};

type IObjectParamSchema = {
  type: keyof typeof TYPES;
  nullable: boolean;
  required?: boolean;
  innerType?: string;
};

export const OBJECTS_VALIDATIONS: { [key: string]: IObjectSchema } = {
  filter: {
    name: 'FilterObject',
    failOnUnexpectedParams: true,
    properties: {
      blockHash: {
        type: 'blockHash',
        nullable: false,
      },
      fromBlock: {
        type: 'blockNumber',
        nullable: false,
      },
      toBlock: {
        type: 'blockNumber',
        nullable: false,
      },
      address: {
        type: 'addressFilter',
        nullable: false,
      },
      topics: {
        type: 'topics',
        nullable: false,
      },
    },
  },
  callTracerConfig: {
    name: 'CallTracerConfig',
    failOnEmpty: true,
    failOnUnexpectedParams: false,
    properties: {
      onlyTopCall: {
        type: 'boolean',
        nullable: false,
        required: false,
      },
    },
  },
  opcodeLoggerConfig: {
    name: 'OpcodeLoggerConfig',
    failOnEmpty: true,
    failOnUnexpectedParams: false,
    properties: {
      // Will be ignored in the implementation,
      // added here only for validation purposes
      disableMemory: {
        type: 'boolean',
        nullable: false,
        required: false,
      },
      enableMemory: {
        type: 'boolean',
        nullable: false,
        required: false,
      },
      disableStack: {
        type: 'boolean',
        nullable: false,
        required: false,
      },
      disableStorage: {
        type: 'boolean',
        nullable: false,
        required: false,
      },
      fullStorage: {
        type: 'boolean',
        nullable: false,
        required: false,
      },
    },
  },
  prestateTracerConfig: {
    name: 'PrestateTracerConfig',
    failOnEmpty: true,
    failOnUnexpectedParams: false,
    properties: {
      disableCode: {
        type: 'boolean',
        nullable: false,
        required: false,
      },
      disableStorage: {
        type: 'boolean',
        nullable: false,
        required: false,
      },
      includeEmpty: {
        type: 'boolean',
        nullable: false,
        required: false,
      },
      diffMode: {
        type: 'boolean',
        nullable: false,
        required: false,
      },
    },
  },
  tracerConfigWrapper: {
    name: 'TracerConfigWrapper',
    failOnEmpty: true,
    // Accept unknown top-level params (e.g. Geth-standard `timeout`, `reexec`, `disableReturnData`)
    // for compatibility with Blockscout, Remix, and other clients. Unknown values are ignored —
    // debug.ts filters top-level config to a known allowlist before forwarding to the tracer.
    failOnUnexpectedParams: false,
    properties: {
      tracer: {
        type: 'tracerType',
        nullable: false,
        required: false,
      },
      tracerConfig: {
        type: 'tracerConfig',
        nullable: false,
        required: false,
      },
      // OpcodeLogger config properties at top level
      enableMemory: {
        type: 'boolean',
        nullable: false,
        required: false,
      },
      disableStack: {
        type: 'boolean',
        nullable: false,
        required: false,
      },
      disableStorage: {
        type: 'boolean',
        nullable: false,
        required: false,
      },
      fullStorage: {
        type: 'boolean',
        nullable: false,
        required: false,
      },
    },
  },
  transaction: {
    name: 'TransactionObject',
    failOnUnexpectedParams: false,
    deleteUnknownProperties: true,
    properties: {
      from: {
        type: 'address',
        nullable: false,
      },
      to: {
        type: 'address',
        nullable: true,
      },
      gas: {
        type: 'quantity',
        nullable: false,
      },
      gasPrice: {
        type: 'quantity',
        nullable: false,
      },
      maxPriorityFeePerGas: {
        type: 'quantity',
        nullable: false,
      },
      maxFeePerGas: {
        type: 'quantity',
        nullable: false,
      },
      value: {
        type: 'quantity',
        nullable: false,
      },
      data: {
        type: 'callData',
        nullable: true,
      },
      type: {
        type: 'byte',
        nullable: false,
      },
      chainId: {
        type: 'quantity',
        nullable: false,
      },
      nonce: {
        type: 'quantity',
        nullable: false,
      },
      input: {
        type: 'callData',
        nullable: false,
      },
      accessList: {
        type: 'array',
        innerType: 'accessListEntry',
        nullable: false,
      },
      authorizationList: {
        type: 'array',
        innerType: 'authorizationListEntry',
        nullable: false,
      },
    },
  },
  accessListEntry: {
    name: 'AccessListEntry',
    properties: {
      address: {
        type: 'address',
        nullable: false,
        required: true,
      },
      storageKeys: {
        type: 'array',
        innerType: 'hash32',
        nullable: false,
        required: true,
      },
    },
  },
  authorizationListEntry: {
    name: 'AuthorizationListEntry',
    properties: {
      address: {
        type: 'address',
        nullable: false,
        required: true,
      },
      chainId: {
        type: 'quantity',
        nullable: false,
        required: true,
      },
      nonce: {
        type: 'quantity',
        nullable: false,
        required: true,
      },
      r: {
        type: 'hex64',
        nullable: false,
        required: true,
      },
      s: {
        type: 'hex64',
        nullable: false,
        required: true,
      },
      yParity: {
        type: 'yParityHex',
        nullable: false,
        required: true,
      },
    },
  },
  ethSubscribeLogsParams: {
    name: 'EthSubscribeLogsParamsObject',
    failOnUnexpectedParams: true,
    properties: {
      address: {
        type: 'addressFilter',
        nullable: false,
        required: false,
      },
      topics: {
        type: 'topics',
        nullable: false,
      },
    },
  },
};

export function validateSchema(schema: IObjectSchema, object: unknown): boolean {
  const properties = object as Record<string, unknown>;
  const expectedParams = Object.keys(schema.properties);
  const actualParams = Object.keys(properties);
  if (schema.failOnUnexpectedParams) {
    const unknownParam = actualParams.find((param) => !expectedParams.includes(param));
    if (unknownParam) {
      throw predefined.INVALID_PARAMETER(`'${unknownParam}' for ${schema.name}`, `Unknown parameter`);
    }
  }
  if (schema.deleteUnknownProperties) {
    const unknownParams = actualParams.filter((param) => !expectedParams.includes(param));
    for (const param of unknownParams) {
      delete properties[param];
    }
  }
  return validateObject(properties, schema);
}

export function validateEthSubscribeLogsParamObject(param: unknown): boolean {
  const schema = OBJECTS_VALIDATIONS.ethSubscribeLogsParams;
  const valid = validateSchema(schema, param);
  const { address } = param as { address?: unknown };
  // Check if the address is an array and has a length of 0
  // address and is not an empty array
  if (valid && Array.isArray(address) && address.length === 0 && schema.properties.address.required) {
    throw predefined.MISSING_REQUIRED_PARAMETER(`'address' for ${schema.name}`);
  }

  return valid;
}

export function validateTracerConfigWrapper(param: unknown): boolean {
  const schema = OBJECTS_VALIDATIONS.tracerConfigWrapper;
  const valid = validateSchema(schema, param);
  const { tracer, tracerConfig } = param as { tracer?: TracerType; tracerConfig?: Record<string, unknown> };

  const opcodeLoggerKeys = Object.keys(OBJECTS_VALIDATIONS.opcodeLoggerConfig.properties);

  // Check for opcodeLogger config properties at the top level
  const topLevelKeys = Object.keys(param as object);
  const hasTopLevelOpcodeLoggerKeys = topLevelKeys.some((k) => opcodeLoggerKeys.includes(k));

  // Don't allow both top-level and nested config properties at the same time
  if (hasTopLevelOpcodeLoggerKeys && tracerConfig) {
    throw predefined.INVALID_PARAMETER(
      1,
      `Cannot specify tracer config properties both at top level and in 'tracerConfig' for ${schema.name}`,
    );
  }

  // Don't allow top-level config properties when tracer is explicitly specified
  if (hasTopLevelOpcodeLoggerKeys && tracer) {
    throw predefined.INVALID_PARAMETER(
      1,
      `Cannot specify tracer config properties at top level when 'tracer' is explicitly set for ${schema.name}`,
    );
  }

  if (tracerConfig) {
    validateNestedTracerConfigKeys(tracer, Object.keys(tracerConfig), schema.name);
  }

  return valid;
}

const TRACER_CONFIG_SCHEMAS: Record<TracerType, IObjectSchema> = {
  [TracerType.CallTracer]: OBJECTS_VALIDATIONS.callTracerConfig,
  [TracerType.OpcodeLogger]: OBJECTS_VALIDATIONS.opcodeLoggerConfig,
  [TracerType.PrestateTracer]: OBJECTS_VALIDATIONS.prestateTracerConfig,
};

/**
 * Rejects a nested tracer config key that belongs to another tracer, naming every tracer that accepts it.
 * Without an explicit tracer only callTracer keys are accepted, and `onlyTopCall` is also accepted
 * (and ignored) for the prestateTracer, as in geth.
 */
function validateNestedTracerConfigKeys(
  tracer: TracerType | undefined,
  configKeys: string[],
  schemaName: string,
): void {
  const allowedKeys = Object.keys(TRACER_CONFIG_SCHEMAS[tracer ?? TracerType.CallTracer].properties);
  if (tracer === TracerType.PrestateTracer) {
    allowedKeys.push(...Object.keys(OBJECTS_VALIDATIONS.callTracerConfig.properties));
  }

  for (const key of configKeys) {
    const owners = (Object.keys(TRACER_CONFIG_SCHEMAS) as TracerType[]).filter((tracerType) =>
      Object.prototype.hasOwnProperty.call(TRACER_CONFIG_SCHEMAS[tracerType].properties, key),
    );

    if (owners.length > 0 && !allowedKeys.includes(key)) {
      throw predefined.INVALID_PARAMETER(
        1,
        `${owners.join('/')} config properties for ${schemaName} are only valid when tracer=${owners.join(' or tracer=')}`,
      );
    }
  }
}
