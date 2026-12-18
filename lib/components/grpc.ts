/* eslint-disable camelcase */

import fs from 'fs';
import path from 'path';

import * as grpc from '@grpc/grpc-js';
import {
    CallOptions,
    ClientDuplexStream,
    ClientReadableStream,
    ClientUnaryCall,
    ClientWritableStream,
    Metadata,
    requestCallback,
} from '@grpc/grpc-js';
import {ConnectivityState} from '@grpc/grpc-js/build/src/connectivity-state';
import * as protoLoader from '@grpc/proto-loader';
import _ from 'lodash';
import sizeof from 'object-sizeof';
import * as protobufjs from 'protobufjs';
import type * as descriptor from 'protobufjs/ext/descriptor';
import {v4 as uuidv4} from 'uuid';

import {
    DEFAULT_GRPC_OPTIONS,
    DEFAULT_LANG_HEADER,
    DEFAULT_PROTO_LOADER_OPTIONS,
    DEFAULT_PROXY_HEADERS,
    DEFAULT_TIMEOUT,
    GatewayErrorCode,
    Lang,
    VERSION,
} from '../constants';
import {
    ActionEndpoint,
    ApiActionConfig,
    ApiServiceGrpcActionConfig,
    ApiServiceReflectGrpcActionConfig,
    BaseSchema,
    EndpointsConfig,
    GRPCActionData,
    GatewayActionResponseData,
    GatewayApiOptions,
    GrpcReflection,
    Headers,
    ParamsOutput,
    ProxyHeadersFunction,
    ProxyHeadersFunctionExtra,
    RequestLogLevel,
} from '../models/common';
import {Dict, GatewayContext} from '../models/context';
import {AppErrorConstructor} from '../models/error';
import {
    getHeadersFromMetadata,
    getProxyHeadersArgs,
    handleError,
    isExtendedActionEndpoint,
    isExtendedGrpcActionEndpoint,
    logRequestProgress,
    sanitizeDebugHeaders,
} from '../utils/common';
import {
    decodeAnyMessageRecursively,
    isConnectivityGrpcError,
    isRecreateServiceError,
    isRetryableGrpcError,
    listenForAbort,
    validateGrpcRequestBody,
} from '../utils/grpc';
import {
    clearReflectionClientCache,
    getCachedReflectionRoot,
    getReflectionRoot,
} from '../utils/grpc-reflection';
import {GrpcError, grpcErrorFactory, isGrpcError, parseGrpcError} from '../utils/parse-error';
import {patchProtoPathResolver} from '../utils/proto-path-resolver';
import {redactSensitiveHeaders} from '../utils/redact-sensitive-headers';
import {validateArgs} from '../utils/validate';

// https://github.com/protobufjs/protobuf.js/issues/1499
declare module 'protobufjs' {
    interface Root {
        toDescriptor(
            protoVersion: string,
        ): protobufjs.Message<descriptor.IFileDescriptorSet> & descriptor.IFileDescriptorSet;
    }
}

interface CredentialsMap {
    insecure: grpc.ChannelCredentials;
    secure: grpc.ChannelCredentials;
    secureWithoutRootCert: grpc.ChannelCredentials;
}

interface ServerStreamAction {
    <RequestType, ResponseType>(
        argument: RequestType,
        metadata: Metadata,
        options?: CallOptions,
    ): ClientReadableStream<ResponseType>;
}

interface ServerStreamAction {
    <RequestType, ResponseType>(
        argument: RequestType,
        options?: CallOptions,
    ): ClientReadableStream<ResponseType>;
}

interface ServerStreamAction {
    <RequestType, ResponseType>(
        argument: RequestType,
        metadata?: Metadata | CallOptions,
        options?: CallOptions,
    ): ClientReadableStream<ResponseType>;
}

interface ClientStreamAction {
    <RequestType, ResponseType>(
        metadata: Metadata,
        options: CallOptions,
        callback: requestCallback<ResponseType>,
    ): ClientWritableStream<RequestType>;
}

interface ClientStreamAction {
    <RequestType, ResponseType>(
        metadata: Metadata,
        callback: requestCallback<ResponseType>,
    ): ClientWritableStream<RequestType>;
}

interface ClientStreamAction {
    <RequestType, ResponseType>(
        options: CallOptions,
        callback: requestCallback<ResponseType>,
    ): ClientWritableStream<RequestType>;
}

interface ClientStreamAction {
    <RequestType, ResponseType>(
        callback: requestCallback<ResponseType>,
    ): ClientWritableStream<RequestType>;
}

interface BidiStreamAction {
    <RequestType, ResponseType>(metadata: Metadata, options?: CallOptions): ClientDuplexStream<
        RequestType,
        ResponseType
    >;
}

interface BidiStreamAction {
    <RequestType, ResponseType>(options?: CallOptions): ClientDuplexStream<
        RequestType,
        ResponseType
    >;
}

interface BidiStreamAction {
    <RequestType, ResponseType>(
        metadata?: Metadata | CallOptions,
        options?: CallOptions,
    ): ClientDuplexStream<RequestType, ResponseType>;
}

interface UnaryAction {
    <T>(
        data: GRPCActionData,
        metadata: grpc.Metadata,
        options: Partial<grpc.CallOptions>,
        callback: grpc.requestCallback<T>,
    ): ClientUnaryCall;
}

type ServiceClient = grpc.Client & {
    [key: string]: UnaryAction | ServerStreamAction | ClientStreamAction | BidiStreamAction;
};

const grpcLoaderOptions = {
    ...DEFAULT_PROTO_LOADER_OPTIONS,
    includeDirs: [path.join(__dirname, '../../proto')],
};
const protoIncludeDirsByRoot = new WeakMap<protobufjs.Root, string[]>();

export interface GrpcContext {
    root: protobufjs.Root;
    credentials: CredentialsMap;
}

export function createRoot(includeGrpcPaths?: string[]): protobufjs.Root {
    const root = new protobufjs.Root();
    root.loadSync(path.resolve(__dirname, '../../proto/google/rpc/code.proto'));
    root.loadSync(path.resolve(__dirname, '../../proto/google/rpc/error_details.proto'));
    root.loadSync(path.resolve(__dirname, '../../proto/google/rpc/status.proto'));
    // Load well-known internal protobufjs types
    root.loadSync('google/protobuf/struct.proto');
    root.loadSync('google/protobuf/wrappers.proto');

    const includeDirs = [...grpcLoaderOptions.includeDirs, ...(includeGrpcPaths ?? [])];
    protoIncludeDirsByRoot.set(root, includeDirs);
    patchProtoPathResolver(root, includeDirs);

    return root;
}

export function getCredentialsMap(
    caCertificatePath?: string | null,
    clientCertificatePath?: string | null,
    clientKeyPath?: string | null,
): CredentialsMap {
    let certificate: Buffer | undefined;
    let clientCertificate: Buffer | undefined;
    let clientKey: Buffer | undefined;

    if (caCertificatePath && fs.existsSync(caCertificatePath)) {
        certificate = fs.readFileSync(caCertificatePath);
    }

    if (clientCertificatePath && fs.existsSync(clientCertificatePath)) {
        clientCertificate = fs.readFileSync(clientCertificatePath);
    }

    if (clientKeyPath && fs.existsSync(clientKeyPath)) {
        clientKey = fs.readFileSync(clientKeyPath);
    }

    return {
        secure: grpc.ChannelCredentials.createSsl(certificate, clientKey, clientCertificate),
        secureWithoutRootCert: grpc.ChannelCredentials.createSsl(),
        insecure: grpc.ChannelCredentials.createInsecure(),
    };
}

function decodeResponse<Context extends GatewayContext>(
    response: any,
    packageRoot: protobufjs.Root,
    ctx: Context,
    encodedFields: string[] = [],
    ErrorConstructor: AppErrorConstructor,
    decodeAnyMessageProtoLoaderOptions?: protobufjs.IConversionOptions,
) {
    const systemFields = ['metadata', 'response', 'error.details'];

    [...systemFields, ...encodedFields].forEach((fieldName) => {
        try {
            const parsedFieldName = fieldName.replace(/\.\*$/, '');
            const fieldValue = _.get(response, parsedFieldName);

            if (fieldValue) {
                _.set(
                    response,
                    parsedFieldName,
                    decodeAnyMessageRecursively(
                        packageRoot,
                        fieldValue,
                        decodeAnyMessageProtoLoaderOptions,
                    ),
                );
            }
        } catch (error) {
            handleError(ErrorConstructor, error, ctx, 'Message decoding failed', {fieldName});
        }
    });
}

function createMetadata<Context extends GatewayContext>({
    options,
    actionConfig,
    config,
    params,
    serviceName,
    proxyHeadersCaller,
    ctx,
    serviceSchema,
}: {
    options: GatewayApiOptions<Context>;
    actionConfig: ApiActionConfig<Context, any>;
    config: ApiServiceGrpcActionConfig<Context, any, any>;
    params: ParamsOutput | undefined;
    serviceName: string;
    proxyHeadersCaller: (
        proxyHeadersFunc: ProxyHeadersFunction,
    ) => ReturnType<ProxyHeadersFunction>;
    ctx: Context;
    serviceSchema?: Pick<BaseSchema[string], 'getAuthHeaders'>;
}) {
    const {headers, requestId, authArgs} = actionConfig;
    const proxyHeaders = [...DEFAULT_PROXY_HEADERS];

    let metadata: Record<string, string> = {
        'x-request-id': requestId,
        'accept-language': headers[DEFAULT_LANG_HEADER] || Lang.Ru,
    };

    if (typeof options.proxyHeaders === 'function') {
        Object.assign(metadata, proxyHeadersCaller(options.proxyHeaders));
    } else if (Array.isArray(options.proxyHeaders)) {
        proxyHeaders.push(...options.proxyHeaders);
    }

    if (typeof config.proxyHeaders === 'function') {
        Object.assign(metadata, proxyHeadersCaller(config.proxyHeaders));
    } else if (Array.isArray(config.proxyHeaders)) {
        proxyHeaders.push(...config.proxyHeaders);
    }

    for (const headerName of proxyHeaders) {
        if (metadata[headerName] === undefined) {
            metadata[headerName] =
                headers[headerName] !== undefined
                    ? headers[headerName]
                    : headers[headerName.toLowerCase()];
        }
    }

    const authHeaders = (
        config.getAuthHeaders ??
        serviceSchema?.getAuthHeaders ??
        options.getAuthHeaders
    )({
        actionType: 'grpc',
        serviceName,
        requestHeaders: headers,
        authArgs,
    });
    Object.assign(metadata, authHeaders);

    if (config.idempotency) {
        const idempotencyKey = headers['idempotency-key'] || uuidv4();
        Object.assign(metadata, {'idempotency-key': idempotencyKey});
    }

    const {headers: actionHeaders = null} = params ?? {};
    if (actionHeaders) {
        Object.keys(actionHeaders).forEach((key) => {
            metadata[key] = actionHeaders[key];
        });
    }

    metadata = _.omitBy({...ctx.getMetadata(), ...metadata}, _.isUndefined) as Record<
        string,
        string
    >;

    const serviceMetadata = new grpc.Metadata();
    Object.keys(metadata).forEach((key) => {
        if (key) {
            serviceMetadata.add(key, metadata[key]);
        }
    });
    return serviceMetadata;
}

function createActionEndpoint(endpointData: ActionEndpoint) {
    return isExtendedActionEndpoint(endpointData) ? endpointData.path : endpointData;
}

const packageObjectsMap: Map<protobufjs.Root, Record<string, grpc.GrpcObject>> = new Map();
const serviceInstancesMap: Record<string, Record<string, ServiceClient>> = {};
const reflectionServiceInstancesMap: Record<string, Record<string, Promise<ServiceClient>>> = {};

// Grace period added to the request deadline before closing a replaced client,
// so in-flight calls from other requests are not killed by close()
const CLIENT_CLOSE_GRACE_MS = 5000;

const serviceCachePromiseSymbol = Symbol('serviceCachePromise');

type ServiceClientWithCacheRef = ServiceClient & {
    [serviceCachePromiseSymbol]?: Promise<ServiceClient>;
};

/**
 * Stamps the resolved client with the promise it was cached under, so
 * `clearInstancesCache` can match a client against the cached promise
 * synchronously. Awaiting the cache entry there instead is not an option: the
 * entry may be a pending promise (e.g. a hanging reflection request) and the
 * await would never settle.
 */
function markCachedServicePromise(promise: Promise<ServiceClient>) {
    promise
        .then((client) => {
            (client as ServiceClientWithCacheRef)[serviceCachePromiseSymbol] = promise;
        })
        .catch(() => {});
    return promise;
}

function closeServiceClient(
    client: ServiceClient | undefined,
    closeTimeout: number,
    onCloseError?: (error: unknown) => void,
) {
    // Try to close service connection (prevent memory leak)
    // Bug in node >= 18.15.0 https://github.com/grpc/grpc-node/issues/2091
    // use setTimeout
    const timer = setTimeout(() => {
        try {
            client?.close?.();
        } catch (error) {
            onCloseError?.(error);
        }
    }, closeTimeout);

    timer.unref?.();
}

/**
 * Removes the failed service client from the cache and schedules closing its
 * connection. Returns `true` if the client was actually removed, `false` if
 * the cache already holds another client (e.g. a concurrent request has
 * re-created it earlier).
 */
function clearInstancesCache<Context extends GatewayContext>(
    service: ServiceClient,
    instancesMap: typeof serviceInstancesMap | typeof reflectionServiceInstancesMap,
    cachePath: [string, string],
    closeTimeout: number,
    ctx: Context,
): boolean {
    const cachedService = _.get(instancesMap, cachePath);

    // The reflection cache stores promises: compare with the promise the
    // client was stamped with on creation (see markCachedServicePromise)
    const cachePromiseRef = (service as ServiceClientWithCacheRef)[serviceCachePromiseSymbol];
    const isCachedService =
        cachedService !== undefined &&
        (cachedService === service || cachedService === cachePromiseRef);

    if (!isCachedService) {
        ctx.log(`Service client not matched cached service for cachePath '${cachePath}'`);
        return false;
    }

    // Remove cached service instance
    _.unset(instancesMap, cachePath);

    closeServiceClient(service, closeTimeout, (error) => {
        ctx.logError('Failed to close connection during clearing instances cache', error, {
            cachePath,
        });
    });

    return true;
}

function getChannelCredential(
    config: ApiServiceGrpcActionConfig<any, any, any>,
    endpointData: ActionEndpoint,
    credentials: CredentialsMap,
): grpc.ChannelCredentials {
    let endpointInsecure;
    let endpointSecureWithoutRootCert;
    let endpointCaCertificatePath;
    let endpointClientCertificatePath;
    let endpointClientKeyPath;

    if (isExtendedGrpcActionEndpoint(endpointData)) {
        endpointInsecure = endpointData?.insecure;
        endpointSecureWithoutRootCert = endpointData?.secureWithoutRootCert;
        endpointCaCertificatePath = endpointData?.caCertificatePath;
        endpointClientCertificatePath = endpointData?.clientCertificatePath;
        endpointClientKeyPath = endpointData?.clientKeyPath;
    }

    const isInsecure = config.insecure || endpointInsecure;
    const isSecureWithoutRootCert = config.secureWithoutRootCert || endpointSecureWithoutRootCert;

    // If endpoint-specific certificates are provided, create new credentials
    if (endpointCaCertificatePath || endpointClientCertificatePath || endpointClientKeyPath) {
        let certificate: Buffer | undefined;
        let clientCertificate: Buffer | undefined;
        let clientKey: Buffer | undefined;

        const caCertPath = endpointCaCertificatePath || config.caCertificatePath;
        const clientCertPath = endpointClientCertificatePath || config.clientCertificatePath;
        const clientKeyPath = endpointClientKeyPath || config.clientKeyPath;

        if (caCertPath && fs.existsSync(caCertPath)) {
            certificate = fs.readFileSync(caCertPath);
        }

        if (clientCertPath && fs.existsSync(clientCertPath)) {
            clientCertificate = fs.readFileSync(clientCertPath);
        }

        if (clientKeyPath && fs.existsSync(clientKeyPath)) {
            clientKey = fs.readFileSync(clientKeyPath);
        }

        return grpc.ChannelCredentials.createSsl(certificate, clientKey, clientCertificate);
    }

    let creds = credentials.secure;
    if (isInsecure) {
        creds = credentials.insecure;
    } else if (isSecureWithoutRootCert) {
        creds = credentials.secureWithoutRootCert;
    }

    return creds;
}

interface CacheStatus {
    time: number;
    isRefresh: boolean;
}
const reflectionCacheStatusMap: Record<string, Record<string, CacheStatus>> = {};

function needRefreshCache(actionEndpoint: string, protoKey: string, reflectionRefreshSec: number) {
    const cacheStatus = _.get(reflectionCacheStatusMap, [protoKey, actionEndpoint]);

    if (!cacheStatus) {
        _.set(reflectionCacheStatusMap, [protoKey, actionEndpoint], {
            time: Date.now() / 1000,
            isRefresh: false,
        });
        return false;
    }

    if (cacheStatus.isRefresh) {
        return false;
    }

    return cacheStatus.time + reflectionRefreshSec < Date.now() / 1000;
}

async function refreshCache(
    actionEndpoint: string,
    config: ApiServiceReflectGrpcActionConfig<any, unknown, unknown, unknown>,
    endpointData: ActionEndpoint,
    grpcOptions: object,
    credentials: CredentialsMap,
) {
    const cacheStatus = _.get(reflectionCacheStatusMap, [config.protoKey, actionEndpoint]);

    if (!cacheStatus) {
        return;
    }

    _.set(reflectionCacheStatusMap, [config.protoKey, actionEndpoint], {
        ...cacheStatus,
        isRefresh: true,
    });

    try {
        const res = await getServiceInstanceReflect(
            config,
            endpointData,
            grpcOptions,
            credentials,
            true,
        );
        const previousServiceInstance = _.get(reflectionServiceInstancesMap, [
            config.protoKey,
            actionEndpoint,
        ]);
        _.set(
            reflectionServiceInstancesMap,
            [config.protoKey, actionEndpoint],
            markCachedServicePromise(Promise.resolve(res)),
        );
        _.set(reflectionCacheStatusMap, [config.protoKey, actionEndpoint], {
            time: Date.now() / 1000,
            isRefresh: false,
        });

        // Close the replaced client, otherwise its connection leaks
        if (previousServiceInstance) {
            Promise.resolve(previousServiceInstance)
                .then((client) => {
                    if (client !== res) {
                        closeServiceClient(client, DEFAULT_TIMEOUT + CLIENT_CLOSE_GRACE_MS);
                    }
                })
                .catch(() => {});
        }
    } catch (e) {
        _.set(reflectionCacheStatusMap, [config.protoKey, actionEndpoint], {
            ...cacheStatus,
            isRefresh: false,
        });
    }
}

function getServiceInstanceReflectCached(
    config: ApiServiceReflectGrpcActionConfig<any, unknown, unknown, unknown>,
    endpointData: ActionEndpoint,
    grpcOptions: object,
    credentials: CredentialsMap,
) {
    if (config.reflection === GrpcReflection.OnEveryRequest) {
        return getServiceInstanceReflect(config, endpointData, grpcOptions, credentials);
    }

    const actionEndpoint = createActionEndpoint(endpointData);
    const cacheKey = [config.protoKey, actionEndpoint];
    const cachedServiceInstance = _.get(reflectionServiceInstancesMap, cacheKey);

    if (cachedServiceInstance) {
        if (
            config.reflectionRefreshSec &&
            needRefreshCache(actionEndpoint, config.protoKey, config.reflectionRefreshSec)
        ) {
            refreshCache(actionEndpoint, config, endpointData, grpcOptions, credentials);
        }

        return cachedServiceInstance;
    }

    const service = markCachedServicePromise(
        getServiceInstanceReflect(config, endpointData, grpcOptions, credentials),
    );
    _.set(reflectionServiceInstancesMap, cacheKey, service);
    service.catch(() => {
        _.set(reflectionServiceInstancesMap, cacheKey, undefined);
    });
    return service;
}

async function getServiceInstanceReflect(
    config: ApiServiceReflectGrpcActionConfig<any, unknown, unknown, unknown>,
    endpointData: ActionEndpoint,
    grpcOptions: object,
    credentials: CredentialsMap,
    isRefreshCache?: boolean,
) {
    const actionEndpoint = createActionEndpoint(endpointData);
    const endpointInsecure = isExtendedGrpcActionEndpoint(endpointData)
        ? endpointData?.insecure
        : undefined;
    const isInsecure = config.insecure || endpointInsecure;
    const creds = isInsecure ? credentials.insecure : credentials.secure;

    const endpointGrpcOptions = isExtendedGrpcActionEndpoint(endpointData)
        ? endpointData.grpcOptions || {}
        : {};

    const combinedGrpcOptions = {
        ...DEFAULT_GRPC_OPTIONS,
        ...grpcOptions,
        ...endpointGrpcOptions,
    };

    let loadedRoot: protobufjs.Root;
    if (config.reflection === GrpcReflection.OnEveryRequest || isRefreshCache) {
        loadedRoot = await getReflectionRoot(
            actionEndpoint,
            config.protoKey,
            creds,
            combinedGrpcOptions,
            isRefreshCache,
        );
    } else {
        loadedRoot = await getCachedReflectionRoot(
            actionEndpoint,
            config.protoKey,
            creds,
            combinedGrpcOptions,
        );
    }

    const descriptor = loadedRoot.toDescriptor('proto3');

    const definition = protoLoader.loadFileDescriptorSetFromObject(
        descriptor,
        DEFAULT_PROTO_LOADER_OPTIONS,
    );

    const packageObject = grpc.loadPackageDefinition(definition);

    const Service = _.get(packageObject, config.protoKey) as typeof grpc.Client;

    const serviceInstance = new Service(
        actionEndpoint,
        creds,
        combinedGrpcOptions,
    ) as unknown as ServiceClient;

    return serviceInstance;
}

function loadAndCachePackageObject(root: protobufjs.Root, protoPath: string): grpc.GrpcObject {
    const cachedPackageObject = packageObjectsMap.get(root)?.[protoPath];

    if (cachedPackageObject) {
        return cachedPackageObject;
    }

    root.loadSync(protoPath);
    const definition = protoLoader.loadSync(protoPath, {
        ...grpcLoaderOptions,
        includeDirs: protoIncludeDirsByRoot.get(root) ?? grpcLoaderOptions.includeDirs,
    });
    const packageObject = grpc.loadPackageDefinition(definition);

    let packageObjectsByRoot = packageObjectsMap.get(root);
    if (!packageObjectsByRoot) {
        packageObjectsByRoot = {};
        packageObjectsMap.set(root, packageObjectsByRoot);
    }
    packageObjectsByRoot[protoPath] = packageObject;

    return packageObject;
}

async function getServiceInstance(
    root: protobufjs.Root,
    config: ApiServiceGrpcActionConfig<any, any, any>,
    endpointData: ActionEndpoint,
    grpcOptions: object,
    credentials: CredentialsMap,
) {
    if ('reflection' in config) {
        return getServiceInstanceReflectCached(config, endpointData, grpcOptions, credentials);
    }

    const actionEndpoint = createActionEndpoint(endpointData);
    const cacheKey = [config.protoKey, actionEndpoint];
    let serviceInstance = _.get(serviceInstancesMap, cacheKey);

    if (!serviceInstance) {
        const packageObject = loadAndCachePackageObject(root, config.protoPath);
        const Service = _.get(packageObject, config.protoKey) as typeof grpc.Client;
        const creds = getChannelCredential(config, endpointData, credentials);
        const endpointGrpcOptions = isExtendedGrpcActionEndpoint(endpointData)
            ? endpointData.grpcOptions || {}
            : {};

        serviceInstance = new Service(actionEndpoint, creds, {
            ...DEFAULT_GRPC_OPTIONS,
            ...grpcOptions,
            ...endpointGrpcOptions,
        }) as unknown as ServiceClient;
        // Save pointer to service in cache
        _.set(serviceInstancesMap, cacheKey, serviceInstance);
    }

    return serviceInstance;
}

async function getResponseData<T, R, Context extends GatewayContext>({
    config,
    requestLogLevel,
    response,
    ctx,
    packageRoot,
    args,
    ErrorConstructor,
    decodeAnyMessageProtoLoaderOptions,
}: {
    config: ApiServiceGrpcActionConfig<Context, any, any>;
    response: T;
    requestLogLevel?: RequestLogLevel;
    ctx: Context;
    packageRoot: protobufjs.Root;
    args: R;
    ErrorConstructor: AppErrorConstructor;
    decodeAnyMessageProtoLoaderOptions?: protobufjs.IConversionOptions;
}) {
    // Handle operation's runtime protocol buffers
    if (response) {
        const encodedFields = config.encodedFields;
        if (Array.isArray(response)) {
            response.forEach((responseItem) =>
                decodeResponse(
                    responseItem,
                    packageRoot,
                    ctx,
                    encodedFields,
                    ErrorConstructor,
                    decodeAnyMessageProtoLoaderOptions,
                ),
            );
        } else if (typeof response === 'object') {
            decodeResponse(
                response,
                packageRoot,
                ctx,
                encodedFields,
                ErrorConstructor,
                decodeAnyMessageProtoLoaderOptions,
            );
        }
    }

    let responseData = response;
    if (config.transformResponseData) {
        try {
            responseData = await config.transformResponseData(response, {
                args,
                ctx,
            });

            logRequestProgress(ctx, requestLogLevel, 'Transformed response data');
        } catch (error) {
            handleError(ErrorConstructor, error, ctx, 'Transform response data failed');
        }
    }
    return responseData;
}

// Function to generate fresh serviceOptions with updated deadline for each attempt
function createServiceOptions(timeout: number) {
    return {
        deadline: Date.now() + timeout,
    };
}

export default function createGrpcAction<Context extends GatewayContext>(
    {root, credentials}: GrpcContext,
    endpoints: EndpointsConfig | undefined,
    config: ApiServiceGrpcActionConfig<Context, any, any>,
    serviceKey: string,
    actionName: string,
    options: GatewayApiOptions<Context>,
    ErrorConstructor: AppErrorConstructor,
    serviceSchema?: Pick<BaseSchema[string], 'getAuthHeaders'>,
) {
    const serviceName = options?.serviceName || serviceKey;

    let getService: (args: unknown) => Promise<ServiceClient>;
    let recreateService: (
        service: ServiceClient,
        closeTimeout: number,
        ctx: Context,
        args?: unknown,
    ) => void;
    let getActionEndpoint: (args: unknown) => string;
    const grpcOptions = options?.grpcOptions || {};

    const clearServiceCache = (
        service: ServiceClient,
        actionEndpoint: string,
        closeTimeout: number,
        ctx: Context,
    ) => {
        const isReflection = 'reflection' in config;
        const instancesMap = isReflection ? reflectionServiceInstancesMap : serviceInstancesMap;
        const cachePath = [config.protoKey, actionEndpoint] as [string, string];

        const cleared = clearInstancesCache(service, instancesMap, cachePath, closeTimeout, ctx);

        // The reflection client channel points to the same endpoint and may be
        // stuck in the same broken state, so re-create it together with the
        // service client
        if (cleared && isReflection) {
            clearReflectionClientCache(actionEndpoint);
        }
    };

    if (!('reflection' in config)) {
        if (!options?.lazyGrpcPackageLoading) {
            loadAndCachePackageObject(root, config.protoPath);
        } else {
            // An Any response can reference a type registered by a service that has not been called yet.
            const resolvedPath = root.resolvePath('', config.protoPath) ?? config.protoPath;
            if (!root.files.includes(resolvedPath)) {
                root.loadSync(config.protoPath);
            }
        }
    }

    if (typeof config.endpoint === 'function') {
        // ToDo: memoize services in cache keys depends on args
        getActionEndpoint = (args) => {
            const endpointData = (
                config.endpoint as (endpoints: EndpointsConfig | undefined, args: unknown) => string
            )(endpoints, args);

            return createActionEndpoint(endpointData);
        };
        getService = (args: unknown) => {
            const endpointData = (
                config.endpoint as (endpoints: EndpointsConfig | undefined, args: unknown) => string
            )(endpoints, args);

            // Client will be created on first request because it depends on args
            return getServiceInstance(root, config, endpointData, grpcOptions, credentials);
        };
        recreateService = (service, closeTimeout, ctx, args) =>
            clearServiceCache(service, getActionEndpoint(args), closeTimeout, ctx);
    } else if (endpoints) {
        let endpointData = endpoints.grpcEndpoint || endpoints.endpoint;

        if (config.endpoint) {
            endpointData = endpoints[config.endpoint];
        }

        if (endpointData) {
            const actionEndpoint = createActionEndpoint(endpointData);

            if (
                'reflection' in config &&
                (config.reflection === GrpcReflection.OnEveryRequest ||
                    config.reflection === GrpcReflection.OnFirstRequest)
            ) {
                getService = () =>
                    getServiceInstanceReflectCached(config, endpointData, grpcOptions, credentials);
            } else {
                getService = () =>
                    getServiceInstance(root, config, endpointData, grpcOptions, credentials);
            }

            recreateService = (service, closeTimeout, ctx) =>
                clearServiceCache(service, actionEndpoint, closeTimeout, ctx);
            getActionEndpoint = () => actionEndpoint;
        }
    }

    return async function action(actionConfig: ApiActionConfig<Context, any, any>) {
        const {args, requestId, headers, ctx: parentCtx, userId, abortSignal} = actionConfig;
        const {action} = config;
        const lang = headers[DEFAULT_LANG_HEADER] || Lang.Ru; // header might be empty string

        const ctx = parentCtx.create(`Gateway ${serviceName} ${actionName} [grpc]`, {
            tags: {
                action: actionName,
                service: serviceName,
                type: 'grpc',
            },
        });

        const startRequestTime = Date.now();
        const requestData = {
            timestamp: startRequestTime,
            service: serviceName,
            action: actionName,
            requestTime: 0,
            requestId,
            requestMethod: action,
            requestUrl: config.protoKey,
            traceId: ctx.getTraceId?.() || '',
            userId: userId || '',
        };

        const debugHeaders: Headers = {
            'x-api-request-action': action,
            'x-api-request-protokey': config.protoKey,
            'x-api-request-lang': lang,
            'x-request-id': requestId,
            'x-gateway-version': VERSION,
        };

        const protopath = 'protoPath' in config ? config.protoPath : undefined;
        if (protopath) {
            debugHeaders['x-api-request-protopath'] = protopath;
        }

        let proxyHeadersExtra: ProxyHeadersFunctionExtra | undefined;
        const proxyHeadersCaller = (proxyHeadersFunc: ProxyHeadersFunction) => {
            if (proxyHeadersExtra === undefined) {
                proxyHeadersExtra = getProxyHeadersArgs(serviceName, actionName, config);
            }

            return proxyHeadersFunc({...headers}, 'rest', proxyHeadersExtra);
        };

        if (typeof options.proxyDebugHeaders === 'function') {
            Object.assign(debugHeaders, proxyHeadersCaller(options.proxyDebugHeaders));
        } else if (Array.isArray(options.proxyDebugHeaders)) {
            for (const headerName of options.proxyDebugHeaders) {
                if (headers[headerName] !== undefined) {
                    debugHeaders[`x-gateway-${headerName}`] = headers[headerName];
                }
            }
        }

        logRequestProgress(ctx, options.requestLogLevel, 'Initiating request', {
            debugHeaders: sanitizeDebugHeaders(debugHeaders),
        });

        const sendStats = (status: number, data: any) => {
            if (options?.sendStats) {
                options.sendStats(
                    {
                        ...data,
                        restStatus: status,
                    },
                    redactSensitiveHeaders(parentCtx, headers),
                    parentCtx,
                    {debugHeaders: sanitizeDebugHeaders(debugHeaders)},
                );
            } else {
                ctx.stats({
                    ...requestData,
                    responseStatus: status,
                });
            }
        };

        function processError(grpcError: GrpcError) {
            const restStatus = _.get(grpcError.getGatewayError(), 'status', 500);

            sendStats(restStatus, {
                ...requestData,
                responseSize: grpcError.getRawError()?.metadata,
                grpcStatus: grpcError.getGatewayError().code,
            });
            ctx.logError(
                'Request failed',
                ErrorConstructor.wrap(grpcError.getAppError(ErrorConstructor)),
                {
                    serviceName,
                    actionName,
                    debugHeaders: sanitizeDebugHeaders(debugHeaders),
                    ...grpcError.getGatewayError(),
                },
            );
            ctx.end();
        }

        let params: ParamsOutput;

        if (config.params) {
            try {
                params = await config.params(args, headers, {ctx});
            } catch (error) {
                handleError(ErrorConstructor, error, ctx, 'Getting config params failed');
                // Fail closed: a failed params must not fall back to the raw args below
                const grpcError = new GrpcError('Getting config params failed', {
                    status: 500,
                    code: GatewayErrorCode.GETTING_PARAMS_FAILED,
                    message: 'Getting config params failed',
                });
                processError(grpcError);
                return Promise.reject({error: grpcError.getGatewayError(), debugHeaders});
            }
        }

        let service: ServiceClient;
        try {
            service = await getService(args);
        } catch (error) {
            handleError(ErrorConstructor, error, ctx, 'getService failed');
            // The reflection client may be the cause of a connectivity failure
            // (e.g. its channel is stuck), drop it so the next request creates
            // a fresh one. On deterministic errors (unknown protoKey, decoding)
            // clearing would only disturb healthy services on the endpoint
            if ('reflection' in config && isConnectivityGrpcError(error as grpc.ServiceError)) {
                try {
                    clearReflectionClientCache(getActionEndpoint(args));
                } catch {
                    // getActionEndpoint may throw for a custom endpoint function
                }
            }
            throw error;
        }

        let stopListeningForAbort: (() => void) | null = null;

        // eslint-disable-next-line complexity
        return new Promise<GatewayActionResponseData<Context, any, any, any>>((resolve, reject) => {
            let endpointData = endpoints?.grpcEndpoint || endpoints?.endpoint;

            if (typeof config.endpoint === 'function') {
                endpointData = config.endpoint(endpoints, args);
            } else if (config.endpoint) {
                endpointData = _.get(endpoints, [config.endpoint]);
            }
            if (!endpointData) {
                const errorText = `Gateway config error. Endpoint has been not found in service "${serviceKey}"`;
                throw new GrpcError(errorText, {
                    status: 400,
                    code: GatewayErrorCode.ENDPOINT_NOT_FOUND,
                    message: errorText,
                });
            }

            const actionEndpoint = getActionEndpoint(args);
            debugHeaders['x-api-request-endpoint'] = actionEndpoint;

            const validationSchema = config.validationSchema || options.validationSchema;
            const invalidParams = validationSchema ? validateArgs(args, validationSchema) : false;

            if (invalidParams) {
                throw new GrpcError('Invalid params', {
                    status: 400,
                    code: GatewayErrorCode.INVALID_PARAMS,
                    message: 'Validation failed',
                    details: {
                        title: 'Invalid params',
                        description: invalidParams,
                    },
                });
            }
            const timeout =
                actionConfig?.timeout ?? config?.timeout ?? options?.timeout ?? DEFAULT_TIMEOUT;

            let serviceOptions: Partial<grpc.CallOptions> = createServiceOptions(timeout);

            const {body = null} = params ?? {body: args};
            // protobufjs >=7.5.5 rejects null/undefined request payloads with
            // ".<Type>: object expected" (any message with fields; >=8.x even for
            // empty messages). An empty request body must be sent as {}.
            const requestBody = body ?? {};

            if (
                'protoPath' in config &&
                config.validateProtoRequest &&
                config.type !== 'clientStream' &&
                config.type !== 'bidi'
            ) {
                const packageObject = loadAndCachePackageObject(root, config.protoPath);
                const protoValidationError: string | null = validateGrpcRequestBody(
                    packageObject,
                    config.protoKey,
                    config.action,
                    requestBody,
                );
                if (protoValidationError) {
                    throw new GrpcError('Invalid params', {
                        status: 400,
                        code: GatewayErrorCode.INVALID_PARAMS,
                        message: 'Validation failed',
                        details: {
                            title: 'Invalid params',
                            description: protoValidationError,
                        },
                    });
                }
            }

            const serviceMetadata = createMetadata({
                options,
                actionConfig,
                config,
                params,
                serviceName,
                proxyHeadersCaller,
                ctx,
                serviceSchema,
            });

            if (!service[action]) {
                reject(
                    new GrpcError('Not found action', {
                        status: 400,
                        code: GatewayErrorCode.GRPC_ACTION_NOT_FOUND,
                        message: `Not found action ${action} in ${serviceKey}`,
                    }),
                );
                return;
            }

            switch (config.type) {
                case 'serverStream': {
                    ctx.log('Creating serverStream request', {
                        debugHeaders: sanitizeDebugHeaders(debugHeaders),
                    });
                    const actionCall = service[action].bind(service) as ServerStreamAction;
                    const stream = actionCall(
                        requestBody,
                        serviceMetadata as Metadata,
                        serviceOptions as CallOptions,
                    );

                    stopListeningForAbort = listenForAbort({
                        signal: abortSignal,
                        config,
                        call: stream,
                        reject,
                    });

                    stream.on('error', (error) => {
                        ctx.log('ServerStream error', {
                            debugHeaders: sanitizeDebugHeaders(debugHeaders),
                        });
                        processError(
                            new GrpcError(
                                'ClientReadableStream error',
                                parseGrpcError(
                                    error as grpc.ServiceError,
                                    root,
                                    lang as Lang,
                                    config.decodeAnyMessageProtoLoaderOptions,
                                ),
                                error as grpc.ServiceError,
                            ),
                        );
                    });

                    stream.on('status', (status: Dict) => {
                        ctx.log('ServerStream status changed', status);
                    });

                    stream.on('end', () => {
                        stopListeningForAbort?.();

                        ctx.log('ServerStream request completed', {
                            debugHeaders: sanitizeDebugHeaders(debugHeaders),
                        });
                        ctx.end();
                    });

                    resolve({debugHeaders, stream});
                    return;
                }
                case 'clientStream': {
                    ctx.log('Creating clientStream request', {
                        debugHeaders: sanitizeDebugHeaders(debugHeaders),
                    });
                    if (!actionConfig.callback) {
                        throw new GrpcError('Invalid action type', {
                            status: 400,
                            code: GatewayErrorCode.ACTION_CALLBACK_REQUIRED,
                            message: `Client stream actions require callback function`,
                        });
                    }
                    const actionCall = service[action].bind(service) as ClientStreamAction;
                    const stream = actionCall(
                        serviceMetadata as Metadata,
                        serviceOptions as CallOptions,
                        actionConfig.callback,
                    );

                    stopListeningForAbort = listenForAbort({
                        signal: abortSignal,
                        config,
                        call: stream,
                        reject,
                    });

                    stream.once('end', () => {
                        stopListeningForAbort?.();
                    });

                    resolve({debugHeaders, stream});

                    return;
                }
                case 'bidi': {
                    ctx.log('Creating serverStream request', {
                        debugHeaders: sanitizeDebugHeaders(debugHeaders),
                    });
                    const actionCall = service[action].bind(service) as BidiStreamAction;
                    const stream = actionCall(
                        serviceMetadata as Metadata,
                        serviceOptions as CallOptions,
                    );

                    stopListeningForAbort = listenForAbort({
                        signal: abortSignal,
                        config,
                        call: stream,
                        reject,
                    });

                    stream.on('error', (error) => {
                        ctx.log('BidiStream error', {
                            debugHeaders: sanitizeDebugHeaders(debugHeaders),
                        });
                        processError(
                            new GrpcError(
                                'BidiStream error',
                                parseGrpcError(
                                    error as grpc.ServiceError,
                                    root,
                                    lang as Lang,
                                    config.decodeAnyMessageProtoLoaderOptions,
                                ),
                                error as grpc.ServiceError,
                            ),
                        );
                    });

                    stream.on('status', (status: Dict) => {
                        ctx.log('BidiStream status changed', status);
                    });

                    stream.on('end', () => {
                        stopListeningForAbort?.();

                        ctx.log('BidiStream request completed', {
                            debugHeaders: sanitizeDebugHeaders(debugHeaders),
                        });
                        ctx.end();
                    });

                    resolve({
                        debugHeaders,
                        stream,
                    });
                    return;
                }
                default: {
                    logRequestProgress(ctx, options.requestLogLevel, 'Starting unary request', {
                        debugHeaders: sanitizeDebugHeaders(debugHeaders),
                    });
                    let retries = actionConfig.retries ?? config.retries ?? 0;
                    let actionCall = service[action].bind(service) as UnaryAction;

                    const callAction = () => {
                        let trailingMetadata: Record<string, grpc.MetadataValue[]> = {};

                        const call = actionCall(
                            requestBody,
                            serviceMetadata,
                            serviceOptions,
                            async (error, response) => {
                                const endRequestTime = Date.now();
                                requestData.requestTime = endRequestTime - startRequestTime;

                                let connectivityState: ConnectivityState | undefined;
                                if (error) {
                                    connectivityState = service
                                        .getChannel()
                                        .getConnectivityState(false);

                                    ctx.log(
                                        `Request connectivity state - code: ${connectivityState}, name: ${ConnectivityState[connectivityState]}`,
                                    );
                                }

                                const shouldRetry =
                                    error &&
                                    retries &&
                                    (options.grpcRetryCondition?.(error) ??
                                        isRetryableGrpcError(error));
                                // A connectivity error on a channel stuck in CONNECTING/
                                // TRANSIENT_FAILURE/SHUTDOWN means the client itself is
                                // likely broken - re-create it (before the retry, if any).
                                // When the channel is READY, a deadline most likely comes
                                // from a slow backend, so the client is re-created only
                                // after retries are exhausted
                                const isChannelBroken =
                                    connectivityState !== undefined &&
                                    connectivityState !== ConnectivityState.READY &&
                                    connectivityState !== ConnectivityState.IDLE;
                                const shouldRecreateService =
                                    error &&
                                    options.grpcRecreateService &&
                                    ((isChannelBroken && isConnectivityGrpcError(error)) ||
                                        (isRecreateServiceError(error) && !shouldRetry));

                                if (shouldRecreateService) {
                                    ctx.log(
                                        `Service client for ${config.protoKey} is going to be re-created`,
                                    );
                                    // Clearing is synchronous, so the retry below can't pick
                                    // up the stale client from the cache
                                    recreateService(
                                        service,
                                        timeout + CLIENT_CLOSE_GRACE_MS,
                                        ctx,
                                        args,
                                    );
                                }

                                if (shouldRetry) {
                                    handleError(
                                        ErrorConstructor,
                                        error,
                                        ctx,
                                        `Request failed, retrying ${retries--} more times`,
                                        {
                                            serviceName,
                                            actionName,
                                            debugHeaders: sanitizeDebugHeaders(debugHeaders),
                                        },
                                    );
                                    // Update pointer to re-created client in local service variable
                                    try {
                                        service = await getService(args);
                                    } catch (getServiceError) {
                                        handleError(
                                            ErrorConstructor,
                                            getServiceError,
                                            ctx,
                                            'getService failed',
                                        );
                                        if (
                                            'reflection' in config &&
                                            isConnectivityGrpcError(
                                                getServiceError as grpc.ServiceError,
                                            )
                                        ) {
                                            clearReflectionClientCache(actionEndpoint);
                                        }
                                        stopListeningForAbort?.();
                                        // Reject instead of throwing: nothing awaits this
                                        // callback, so a thrown error would leave the request
                                        // promise pending forever
                                        reject(getServiceError);
                                        return;
                                    }

                                    stopListeningForAbort?.();

                                    // Update service
                                    actionCall = service[action].bind(service) as UnaryAction;
                                    // Update serviceOptions with a fresh deadline for the retry
                                    serviceOptions = createServiceOptions(timeout);
                                    callAction();
                                    return;
                                }

                                if (error) {
                                    stopListeningForAbort?.();
                                    reject(
                                        new GrpcError(
                                            'gRPC request error',
                                            parseGrpcError(
                                                error,
                                                root,
                                                lang as Lang,
                                                config.decodeAnyMessageProtoLoaderOptions,
                                            ),
                                            error,
                                        ),
                                    );
                                    return;
                                }

                                const responseData = await getResponseData({
                                    requestLogLevel: options.requestLogLevel,
                                    response,
                                    ctx,
                                    config,
                                    args,
                                    packageRoot: root,
                                    ErrorConstructor,
                                    decodeAnyMessageProtoLoaderOptions:
                                        config.decodeAnyMessageProtoLoaderOptions,
                                });
                                const responseHeaders: Headers = {};

                                if (config.proxyResponseHeaders) {
                                    const proxyResponseHeaders = [];
                                    const headersFromMetadata =
                                        getHeadersFromMetadata(trailingMetadata);

                                    if (typeof config.proxyResponseHeaders === 'function') {
                                        Object.assign(
                                            responseHeaders,
                                            config.proxyResponseHeaders(
                                                headersFromMetadata,
                                                'grpc',
                                            ),
                                        );
                                    } else if (Array.isArray(config.proxyResponseHeaders)) {
                                        proxyResponseHeaders.push(...config.proxyResponseHeaders);
                                    }

                                    for (const headerName of proxyResponseHeaders) {
                                        if (responseHeaders[headerName] === undefined) {
                                            responseHeaders[headerName] =
                                                headersFromMetadata[headerName];
                                        }
                                    }
                                }

                                Object.assign(
                                    debugHeaders,
                                    getHeadersFromMetadata(trailingMetadata, 'x-metadata-'),
                                );

                                sendStats(200, {
                                    ...requestData,
                                    responseSize:
                                        config.calculateResponseSize === false
                                            ? 0
                                            : sizeof(response),
                                    grpcStatus: 0,
                                });

                                ctx.log('Request completed', {
                                    debugHeaders: sanitizeDebugHeaders(debugHeaders),
                                });
                                ctx.end();

                                stopListeningForAbort?.();

                                return resolve({responseData, responseHeaders, debugHeaders});
                            },
                        );

                        call.on('status', (status) => {
                            trailingMetadata = status.metadata.toJSON();
                        });

                        stopListeningForAbort = listenForAbort({
                            signal: abortSignal,
                            config,
                            call,
                            reject,
                        });
                    };

                    callAction();
                }
            }
        }).catch((error: Error | GrpcError) => {
            const grpcError = isGrpcError(error) ? error : grpcErrorFactory(error);
            processError(grpcError);

            stopListeningForAbort?.();

            return Promise.reject({error: grpcError.getGatewayError(), debugHeaders});
        });
    };
}
