// SPDX-License-Identifier: Apache-2.0

import { JsonRpcError, predefined } from '../errors/JsonRpcError';
import * as Constants from './constants';
import { type IObjectSchema } from './objectTypes';
import { type ParamTypeValidator, TYPES } from './types';

export function validateObject<T extends object>(object: T, filters: IObjectSchema): boolean {
  const properties = object as Record<string, unknown>;

  for (const property of Object.keys(filters.properties)) {
    const validation = filters.properties[property];
    const param = properties[property];

    if (requiredIsMissing(param, validation.required)) {
      throw predefined.MISSING_REQUIRED_PARAMETER(`'${property}' for ${filters.name}`);
    }

    if (isValidAndNonNullableParam(param, validation.nullable)) {
      try {
        const result = TYPES[validation.type].test(param, validation.innerType);

        if (!result) {
          throw predefined.INVALID_PARAMETER(
            `'${property}' for ${filters.name}`,
            `${describeViolation(TYPES[validation.type], param)}, value: ${stringifyParam(param)}`,
          );
        }
      } catch (error) {
        if (error instanceof JsonRpcError) {
          throw predefined.INVALID_PARAMETER(
            `'${property}' for ${filters.name}`,
            `${describeViolation(TYPES[validation.type], param)}, value: ${stringifyParam(param)}`,
          );
        }

        throw error;
      }
    }
  }

  const paramsMatchingFilters = Object.keys(filters.properties).filter((key) => properties[key] !== undefined);
  return !filters.failOnEmpty || paramsMatchingFilters.length > 0;
}

export function validateArray(array: unknown[], innerType?: string): boolean {
  if (!innerType) return true;

  const isInnerType = (element: unknown): boolean => TYPES[innerType as keyof typeof TYPES].test(element);

  return array.every(isInnerType);
}

export function requiredIsMissing(param: unknown, required: boolean | undefined): boolean {
  return required === true && param === undefined;
}

export function isValidAndNonNullableParam(param: unknown, nullable: boolean): boolean {
  return param !== undefined && (param !== null || !nullable);
}

/**
 * Returns the validator's explanation of why a value was rejected, or its generic error when it has none.
 */
export function describeViolation(validator: ParamTypeValidator, param: unknown): string {
  return validator.explain ? validator.explain(param) : validator.error;
}

/**
 * Renders a parameter for an error message, serializing objects and arrays as JSON. Long values are cut,
 * so that a rejected oversized parameter is not sent back in full.
 */
export function stringifyParam(param: unknown): string {
  const text = String(typeof param === 'object' ? JSON.stringify(param) : param);
  return text.length > Constants.ERROR_VALUE_MAX_LENGTH
    ? `${text.slice(0, Constants.ERROR_VALUE_MAX_LENGTH)}... (${text.length} characters)`
    : text;
}
