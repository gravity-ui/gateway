import querystring from 'querystring';
import url from 'url';

import type {AxiosRequestConfig} from 'axios';
import _ from 'lodash';
import {v4 as uuidv4} from 'uuid';

import {
    DEFAULT_LANG_HEADER,
    DEFAULT_PROXY_HEADERS,
    DEFAULT_TIMEOUT,
    ECMA_STRING_SIZE,
    GatewayErrorCode,
    Lang,
    VERSION,
} from '../constants';
import {
    ApiActionConfig,
    ApiServiceRestActionConfig,
    BaseSchema,
    EndpointsConfig,
    GatewayApiOptions,
    GatewayError,
    Headers,
    ParamsOutput,
    ProxyHeadersFunction,
    ProxyHeadersFunctionExtra,
    ResponseError,
    Stats,
} from '../models/common';
import {GatewayContext} from '../models/context';
import {AppErrorConstructor} from '../models/error';
import {getAxiosClient} from '../utils/axios';
import {
    getProxyHeadersArgs,
    handleError,
    isExtendedActionEndpoint,
    isExtendedRestActionEndpoint,
    logRequestProgress,
    sanitizeDebugHeaders,
} from '../utils/common';
import {parseRestError} from '../utils/parse-error';
import {pipeThroughByteCounter} from '../utils/pipe-through-byte-counter';
import {redactSensitiveHeaders} from '../utils/redact-sensitive-headers';
import {getPathArgsProxy, validateArgs} from '../utils/validate';

function getRestResponseSize<Context extends GatewayContext>(
    data: unknown,
    ctx: Context,
    ErrorConstructor: AppErrorConstructor,
) {
    if (Buffer.isBuffer(data)) {
        return data.length;
    }

    let responseSize = 0;
    try {
        responseSize = ECMA_STRING_SIZE * JSON.stringify(data)?.length;
    } catch (error) {
        handleError(ErrorConstructor, error, ctx, 'Calculate response size failed');
    }

    return responseSize;
}

function getConfigSerializerFunction(config: ApiServiceRestActionConfig<any, any, any>) {
    if (typeof config.paramsSerializer === 'function') {
        return config.paramsSerializer;
    }
    if (config.paramsSerializer && 'serialize' in config.paramsSerializer) {
        return config.paramsSerializer.serialize;
    }
    return undefined;
}

export default function createRestAction<Context extends GatewayContext>(
    endpoints: EndpointsConfig | undefined,
    config: ApiServiceRestActionConfig<Context, any, any>,
    serviceKey: string,
    actionName: string,
    options: GatewayApiOptions<Context>,
    ErrorConstructor: AppErrorConstructor,
    serviceSchema?: Pick<BaseSchema[string], 'getAuthHeaders'>,
) {
    const timeout = config?.timeout ?? options?.axiosConfig?.timeout ?? options?.timeout;
    const defaultAxiosClient = getAxiosClient(
        timeout,
        config?.retries,
        config?.axiosRetryCondition ?? options?.axiosRetryCondition,
        options?.axiosConfig,
        options?.axiosInterceptors,
    );

    /* eslint-disable complexity */
    return async function action(
        actionConfig: ApiActionConfig<Context, any>,
    ): Promise<{responseData: unknown; responseHeaders?: Headers; debugHeaders: Headers}> {
        const {
            args,
            requestId,
            headers: requestHeaders,
            ctx: parentCtx,
            authArgs,
            userId,
            abortSignal,
        } = actionConfig;
        const debugHeaders: Headers = {};
        const lang = requestHeaders[DEFAULT_LANG_HEADER] || Lang.Ru; // header might be empty string
        const serviceName = options?.serviceName || serviceKey;
        const idempotency = config.idempotency;

        const ctx = parentCtx.create(`Gateway ${serviceName} ${actionName} [rest]`, {
            tags: {
                action: actionName,
                service: serviceName,
                type: 'rest',
            },
        });
        logRequestProgress(ctx, options.requestLogLevel, 'Initiating request');

        const handleInvalidParams = (invalidParams: string, title = 'Invalid params') => {
            ctx.log(title, {invalidParams});
            ctx.end();

            return {
                error: {
                    status: 400,
                    message: 'Validation failed',
                    code: GatewayErrorCode.INVALID_PARAMS,
                    details: {
                        title,
                        description: invalidParams,
                    },
                },
                debugHeaders,
            };
        };

        const validationSchema = config.validationSchema || options.validationSchema;
        if (validationSchema) {
            const invalidParams = validateArgs(args, validationSchema);

            if (invalidParams) {
                return Promise.reject(handleInvalidParams(invalidParams));
            }
        }

        let endpointData = endpoints?.endpoint;

        if (typeof config.endpoint === 'function') {
            endpointData = config.endpoint(endpoints, args);
        } else if (config.endpoint) {
            endpointData = _.get(endpoints, [config.endpoint]);
        }

        if (!endpointData) {
            const errorText = `Gateway config error. Endpoint has been not found in service "${serviceKey}"`;
            ctx.log(errorText, {serviceName, actionName});
            ctx.end();

            return Promise.reject({
                error: {
                    status: 400,
                    code: GatewayErrorCode.ENDPOINT_NOT_FOUND,
                    message: errorText,
                },
            });
        }

        const actionEndpoint = isExtendedActionEndpoint(endpointData)
            ? endpointData.path
            : endpointData;
        const endpointAxiosConfig = isExtendedRestActionEndpoint(endpointData)
            ? endpointData.axiosConfig
            : undefined;

        const actionPath =
            typeof config.path === 'function'
                ? config.path(
                      getPathArgsProxy(args, options.encodePathArgs, !validationSchema, (param) => {
                          throw handleInvalidParams(param, 'Invalid path params');
                      }),
                  )
                : config.path;

        const actionURL = actionEndpoint + actionPath;
        const parsedActionURL = url.parse(actionURL);
        const proxyHeaders = [...DEFAULT_PROXY_HEADERS];

        let actionHeaders: Headers = {
            // It's important not to lose the port in HOST header
            host: parsedActionURL.host ?? undefined,
            accept: 'application/json, */*',
            'accept-encoding': 'gzip, deflate',
            'accept-language': lang,
            'x-gateway-version': VERSION,
        };

        let proxyHeadersExtra: ProxyHeadersFunctionExtra | undefined;
        const proxyHeadersCaller = (proxyHeadersFunc: ProxyHeadersFunction) => {
            if (proxyHeadersExtra === undefined) {
                proxyHeadersExtra = getProxyHeadersArgs(serviceName, actionName);
            }

            return proxyHeadersFunc({...requestHeaders}, 'rest', proxyHeadersExtra);
        };

        if (typeof options.proxyHeaders === 'function') {
            Object.assign(actionHeaders, proxyHeadersCaller(options.proxyHeaders));
        } else if (Array.isArray(options.proxyHeaders)) {
            proxyHeaders.push(...options.proxyHeaders);
        }

        if (typeof config.proxyHeaders === 'function') {
            Object.assign(actionHeaders, proxyHeadersCaller(config.proxyHeaders));
        } else if (Array.isArray(config.proxyHeaders)) {
            proxyHeaders.push(...config.proxyHeaders);
        }

        for (const headerName of proxyHeaders) {
            if (actionHeaders[headerName] === undefined) {
                actionHeaders[headerName] =
                    requestHeaders[headerName] !== undefined
                        ? requestHeaders[headerName]
                        : requestHeaders[headerName.toLowerCase()];
            }
        }

        if (requestId) {
            actionHeaders['x-request-id'] = requestId;
        }

        if (idempotency) {
            actionHeaders['idempotency-key'] = requestHeaders['idempotency-key'] || uuidv4();
        }

        const authHeaders = (
            config.getAuthHeaders ??
            serviceSchema?.getAuthHeaders ??
            options.getAuthHeaders
        )({
            actionType: 'rest',
            serviceName,
            requestHeaders,
            authArgs,
        });
        Object.assign(actionHeaders, authHeaders);

        actionHeaders = _.omitBy(actionHeaders, _.isUndefined);

        let params: ParamsOutput | undefined;

        if (config.params) {
            try {
                params = await config.params(args, actionHeaders, {ctx});
            } catch (error) {
                handleError(ErrorConstructor, error, ctx, 'Getting config params failed');
                ctx.end();
                return Promise.reject({
                    error: {
                        status: 500,
                        code: GatewayErrorCode.GETTING_PARAMS_FAILED,
                        message: 'Getting config params failed',
                    },
                    debugHeaders,
                });
            }
        }

        const {body = undefined, query = undefined, headers = actionHeaders} = params ?? {};

        let requestBody;
        const serializer = getConfigSerializerFunction(config);
        const preparedQuery =
            serializer && query ? serializer(query) : querystring.stringify(query);
        const requestUrl = actionURL + (query ? '?' + preparedQuery : '');

        try {
            let encodedRequestBody = '';
            if (body instanceof Buffer) {
                encodedRequestBody = '[Buffer]';
            } else {
                encodedRequestBody = encodeURIComponent(
                    typeof body === 'object' ? JSON.stringify(body) : String(body),
                );
            }

            if (encodedRequestBody.length < 256) {
                requestBody = encodedRequestBody;
            }
        } catch (error) {
            handleError(ErrorConstructor, error, ctx, 'Stringify request body failed');
        }

        Object.assign(debugHeaders, {
            'x-api-request-method': config.method,
            'x-api-request-url': requestUrl,
            'x-api-request-body': requestBody ? requestBody : null,
            'x-api-request-lang': lang,
            'x-request-id': requestId,
            'x-gateway-version': VERSION,
        });

        if (headers['content-type']) {
            debugHeaders['x-api-content-type'] = headers['content-type'];
        }

        if (typeof options.proxyDebugHeaders === 'function') {
            Object.assign(debugHeaders, proxyHeadersCaller(options.proxyDebugHeaders));
        } else if (Array.isArray(options.proxyDebugHeaders)) {
            for (const headerName of options.proxyDebugHeaders) {
                if (headers[headerName] !== undefined) {
                    debugHeaders[`x-gateway-${headerName}`] = headers[headerName];
                }
            }
        }

        const startRequestTime = Date.now();

        let axiosClient = defaultAxiosClient;

        const customActionTimeout =
            actionConfig.timeout ?? config.timeout ?? endpointAxiosConfig?.timeout ?? timeout;
        const customActionRetries = actionConfig.retries ?? config.retries;

        if (
            actionConfig.timeout !== undefined ||
            actionConfig.retries !== undefined ||
            endpointAxiosConfig
        ) {
            const customActionAxiosConfig = endpointAxiosConfig
                ? {...options?.axiosConfig, ...endpointAxiosConfig}
                : options?.axiosConfig;
            axiosClient = getAxiosClient(
                customActionTimeout,
                customActionRetries,
                config?.axiosRetryCondition ?? options?.axiosRetryCondition,
                customActionAxiosConfig,
                options?.axiosInterceptors,
            );
        }

        headers['x-request-timeout'] = customActionTimeout ?? DEFAULT_TIMEOUT;

        logRequestProgress(ctx, options.requestLogLevel, 'Starting request', {
            debugHeaders: sanitizeDebugHeaders(debugHeaders),
        });

        const requestData: Record<string, string | number> = {
            timestamp: startRequestTime,
            service: serviceName,
            action: actionName,
            requestId,
            requestMethod: config.method,
            requestUrl: actionURL,
            traceId: ctx.getTraceId?.() || '',
            userId: userId || '',
        };

        const requestConfig: AxiosRequestConfig = {
            url: actionURL,
            method: config.method,
            data: body,
            params: query,
            headers: ctx ? {...ctx.getMetadata(), ...headers} : headers,
            maxRedirects: config.maxRedirects,
            signal: config.abortOnClientDisconnect ? abortSignal : undefined,
        };

        if (config.paramsSerializer) {
            Object.assign(requestConfig, {
                paramsSerializer: config.paramsSerializer,
            });
        }

        if (config.responseType) {
            Object.assign(requestConfig, {
                responseType: config.responseType,
            });
        }

        try {
            const response = await axiosClient.request(requestConfig);
            const responseHeaders: Headers = {};

            const endRequestTime = Date.now();
            requestData.requestTime = endRequestTime - startRequestTime;

            const actualResponseContentType = response.headers?.['Content-Type'];
            const expectedResponseContentType =
                config.expectedResponseContentType || options.expectedResponseContentType;

            if (actualResponseContentType && expectedResponseContentType) {
                let isInvalidResponseContentType;

                if (Array.isArray(expectedResponseContentType)) {
                    isInvalidResponseContentType = !expectedResponseContentType.includes(
                        String(actualResponseContentType),
                    );
                } else {
                    isInvalidResponseContentType =
                        expectedResponseContentType !== actualResponseContentType;
                }

                if (isInvalidResponseContentType) {
                    ctx.log('Invalid response content type', {
                        expectedResponseContentType,
                        actualResponseContentType,
                    });
                    ctx.end();

                    return Promise.reject({
                        error: {
                            status: 415,
                            message: 'Response content type validation failed',
                            code: GatewayErrorCode.INVALID_RESPONSE_CONTENT_TYPE,
                            details: {
                                title: 'Invalid response content type',
                                description: `Expected to get ${expectedResponseContentType} but got ${actualResponseContentType}`,
                            },
                        },
                        debugHeaders,
                    });
                }
            }

            if (config.transformResponseData) {
                try {
                    response.data = await config.transformResponseData(response.data, {
                        args,
                        ctx,
                        headers: response.headers,
                    });

                    logRequestProgress(ctx, options.requestLogLevel, 'Transformed response data');
                } catch (error) {
                    handleError(ErrorConstructor, error, ctx, 'Transform response data failed');
                }
            }

            if (config.proxyResponseHeaders) {
                const proxyResponseHeaders = [];

                if (typeof config.proxyResponseHeaders === 'function') {
                    Object.assign(
                        responseHeaders,
                        config.proxyResponseHeaders({...response.headers}, 'rest'),
                    );
                } else if (Array.isArray(config.proxyResponseHeaders)) {
                    proxyResponseHeaders.push(...config.proxyResponseHeaders);
                }

                for (const headerName of proxyResponseHeaders) {
                    if (responseHeaders[headerName] === undefined) {
                        responseHeaders[headerName] = response.headers[headerName];
                    }
                }
            }

            if (options?.sendStats) {
                const emitStats = (responseSize: number, restStatus: number) =>
                    options.sendStats?.(
                        {...requestData, responseSize, restStatus} as Stats,
                        redactSensitiveHeaders(parentCtx, headers),
                        parentCtx,
                        {debugHeaders: sanitizeDebugHeaders(debugHeaders)},
                    );

                if (response.data && typeof response.data.pipe === 'function') {
                    response.data = pipeThroughByteCounter(response.data, (streamedBytes) =>
                        emitStats(streamedBytes, 200),
                    );
                } else {
                    emitStats(getRestResponseSize(response?.data, ctx, ErrorConstructor), 200);
                }
            } else {
                ctx.stats({
                    ...requestData,
                    responseStatus: 200,
                });
            }

            ctx.log('Request completed', {debugHeaders: sanitizeDebugHeaders(debugHeaders)});
            ctx.end();

            return {responseData: response.data, responseHeaders, debugHeaders};
        } catch (error) {
            let parsedError;

            const endRequestTime = new Date().getTime();
            requestData.requestTime = endRequestTime - startRequestTime;

            if (
                error &&
                error instanceof Object &&
                'response' in error &&
                config.transformResponseError
            ) {
                try {
                    parsedError = await config.transformResponseError(
                        error.response as ResponseError,
                        {
                            args,
                            ctx,
                        },
                    );

                    ctx.log('Transformed response error');
                } catch (error) {
                    handleError(ErrorConstructor, error, ctx, 'Transform response error failed');
                }
            }

            if (!parsedError) {
                try {
                    parsedError = parseRestError(error, lang);
                } catch (error) {
                    handleError(ErrorConstructor, error, ctx, 'Error parse rest error');
                }
            }

            const responseStatus = _.get(parsedError, 'status') || _.get(error, 'status', 500);

            if (options?.sendStats) {
                options.sendStats(
                    {
                        ...requestData,
                        responseSize: getRestResponseSize(
                            (error as any)?.response?.data,
                            ctx,
                            ErrorConstructor,
                        ),
                        restStatus: responseStatus,
                        userId,
                    } as Stats,
                    redactSensitiveHeaders(parentCtx, headers),
                    parentCtx,
                    {debugHeaders: sanitizeDebugHeaders(debugHeaders)},
                );
            } else {
                ctx.stats({
                    ...requestData,
                    responseStatus,
                });
            }

            ctx.logError('Request failed', error, {
                actionURL,
                parsedError,
                serviceName,
                debugHeaders: sanitizeDebugHeaders(debugHeaders),
            });
            ctx.end();

            return Promise.reject({
                error: {...parsedError, requestId} as GatewayError,
                debugHeaders,
            });
        }
    };
}
