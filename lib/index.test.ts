import {once} from 'events';
import path from 'path';
import {EventEmitter, PassThrough, Readable} from 'stream';
import {finished} from 'stream/promises';

import axios, {AxiosRequestConfig} from 'axios';
import MockAdapter from 'axios-mock-adapter';

import {DEFAULT_AXIOS_OPTIONS, GatewayErrorCode} from './constants';

import {
    GetAuthHeadersParams,
    ProxyHeadersFunction,
    createBeforeActionResponse,
    getGatewayControllers,
} from './index';

const mock = new MockAdapter(axios);
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

class CoreContext {
    utils = {};
    create() {
        return new CoreContext();
    }
    log() {}
    logError() {}
    end() {}
    stats() {}
    getMetadata() {
        return {};
    }
}

class ErrorConstructor extends Error {
    static wrap(error: Error) {
        return error;
    }
}

const generateContext = () => {
    const ctx = new CoreContext();

    return ctx;
};

const mockConnection = () => {
    return {
        once: jest.fn(),
        removeListener: jest.fn(),
    };
};

const testMsgRoot = 'root result';
const testMsgExample = 'example result';
const testMsgOverrided = 'overrided result';
const testMsgAnotherAction = 'another action result';
const testMsgDebugBody = 'debug body';
const testMsgAborted = 'aborted';
mock.onGet('https://example.com/root').reply(200, testMsgRoot);
mock.onGet('https://example.com/another-action').reply(200, testMsgAnotherAction);
mock.onGet('https://example.com/example').reply(200, testMsgExample);
mock.onGet('https://example.com/overrided').reply(200, testMsgOverrided);
mock.onGet('https://example.com/aborted').reply(200, testMsgAborted);
mock.onPost('https://example.com/info').reply(({headers, data}: AxiosRequestConfig) => [
    200,
    {headers, data: JSON.parse(data)},
]);
mock.onPost('https://example.com/debug-body').reply(200, testMsgDebugBody);

const config = {
    env: 'testing',
    installation: 'external',
    caCertificatePath: null,
    ErrorConstructor,
    getAuthArgs: () => ({}),
    getAuthHeaders: () => undefined,
    withDebugHeaders: false,
    proxyHeaders: [],
};
const endpoints = {
    external: {
        testing: {
            endpoint: 'https://example.com',
        },
    },
};
const params = {
    requestId: '111',
    headers: {},
    args: {},
    ctx: generateContext(),
    authArgs: {},
};

const rootSchema = {
    rootService: {
        serviceName: 'test',
        actions: {
            getRoot: {
                path: () => '/root',
                method: 'GET' as const,
            },
            getAnotherAction: {
                path: () => '/another-action',
                method: 'GET' as const,
            },
            _hiddenAction: {
                path: () => '/root',
                method: 'GET' as const,
            },
            _getInfo: {
                method: 'POST' as const,
                path: () => '/info',
                params: (body: any) => ({body}),
            },
            mixedInfo: (api: any, args: any) => api.rootService._getInfo(args),
            mixedInfoWithDelay: async (api: any, args: any) => {
                await sleep(1000);
                return api.rootService._getInfo(args);
            },
            mixedRoot: (api: any, args: any) => api.rootService.getRoot(args),
            mixedRootScope: (api: any, args: any) => api.root.rootService.getRoot(args),
            mixedScope: (api: any, args: any) => api.example.exampleService.getExample(args),
            debugBody: {
                path: () => '/debug-body',
                method: 'POST' as const,
                params: (body: any) => ({body}),
            },
        },
        endpoints,
    },
};

describe('requestLogLevel', () => {
    it.each([
        [undefined, true, false],
        ['info', true, false],
        ['debug', true, true],
        ['debug', false, false],
    ] as const)(
        'level %s, debug logger %s',
        async (requestLogLevel, hasDebugLogger, expectDebug) => {
            const log = jest.fn();
            const logDebug = jest.fn();
            const child = Object.assign(new CoreContext(), {log}, hasDebugLogger && {logDebug});
            const ctx = Object.assign(new CoreContext(), {create: () => child});
            const {api} = getGatewayControllers({root: rootSchema}, {...config, requestLogLevel});

            await api.root.rootService.getRoot({...params, ctx});

            const messages = (logger: typeof log) => logger.mock.calls.map(([message]) => message);
            const progress = ['Initiating request', 'Starting request'];
            expect(messages(logDebug)).toEqual(expectDebug ? progress : []);
            expect(messages(log)).toEqual(
                expectDebug ? ['Request completed'] : [...progress, 'Request completed'],
            );
        },
    );
});

const EXAMPLE_SCHEMA_SERVICE_NAME = 'example';
const EXAMPLE_SCHEMA_ACTION_NAME = 'getExample';

const exampleSchema = {
    exampleService: {
        serviceName: EXAMPLE_SCHEMA_SERVICE_NAME,
        actions: {
            [EXAMPLE_SCHEMA_ACTION_NAME]: {
                path: () => '/example',
                method: 'GET' as const,
            },
        },
        endpoints,
    },
};
const overrideRootServiceSchema = {
    getRoot: {
        serviceName: 'test',
        actions: {
            getOverrided: {
                path: () => '/overrided',
                method: 'GET' as const,
            },
        },
        endpoints,
    },
    overrideService: {
        serviceName: 'test',
        actions: {
            getOverrided: {
                path: () => '/overrided',
                method: 'GET' as const,
            },
        },
        endpoints,
    },
};

describe('getGatewayControllers', () => {
    test.each([200, 400])('reports Buffer size in bytes for REST status %i', async (status) => {
        const data = Buffer.from([0, 255, 128]);
        const toJSON = jest.spyOn(data, 'toJSON');
        mock.onGet('https://example.com/buffer').replyOnce(status, data);
        const sendStats = jest.fn();
        const getBuffer = {
            method: 'GET' as const,
            path: () => '/buffer',
            responseType: 'arraybuffer' as const,
        };
        const root = {service: {endpoints, actions: {getBuffer}}};
        const {api} = getGatewayControllers({root}, {...config, sendStats});

        const response = api.service.getBuffer(params);
        if (status === 200) {
            await expect(response).resolves.toMatchObject({responseData: data});
        } else {
            await expect(response).rejects.toMatchObject({error: {status}});
        }

        expect(sendStats.mock.calls[0][0]).toMatchObject({responseSize: data.length});
        expect(toJSON).not.toHaveBeenCalled();
    });

    test('disables the timeout for one REST call without changing the default', async () => {
        mock.resetHistory();
        const {api} = getGatewayControllers({root: rootSchema}, {...config, timeout: 5000});

        await api.rootService.getRoot({...params, timeout: 0});
        await api.rootService.getRoot(params);

        expect(mock.history.get.map((request) => request.timeout)).toEqual([0, 5000]);
    });

    describe('REST retry overrides', () => {
        const retrySchema = {
            retryService: {
                endpoints,
                actions: {
                    retry: {
                        method: 'GET' as const,
                        path: () => '/retry',
                        retries: 2,
                    },
                },
            },
        };

        beforeEach(() => {
            jest.useFakeTimers();
            mock.resetHistory();
            mock.onGet('https://example.com/retry').reply(503);
        });

        afterEach(() => {
            jest.useRealTimers();
        });

        test('disables retries for one call without changing the schema defaults', async () => {
            const {api} = getGatewayControllers({root: retrySchema}, config);

            const response = expect(
                api.retryService.retry({...params, retries: 0}),
            ).rejects.toMatchObject({error: {status: 503}});
            await Promise.all([response, jest.runAllTimersAsync()]);
            expect(mock.history.get).toHaveLength(1);
            expect(mock.history.get[0].maxContentLength).toBe(
                DEFAULT_AXIOS_OPTIONS.maxContentLength,
            );
            expect(mock.history.get[0].httpAgent).toBe(DEFAULT_AXIOS_OPTIONS.httpAgent);
            expect(mock.history.get[0].httpsAgent).toBe(DEFAULT_AXIOS_OPTIONS.httpsAgent);

            // A per-call override must not change the shared client's retry settings.
            mock.resetHistory();
            const nextResponse = expect(api.retryService.retry(params)).rejects.toMatchObject({
                error: {status: 503},
            });
            await Promise.all([nextResponse, jest.runAllTimersAsync()]);
            expect(mock.history.get).toHaveLength(3);
        });
    });

    describe('REST path validation', () => {
        const pathSchema = {
            rootService: {
                endpoints,
                actions: {
                    getPath: {
                        method: 'GET' as const,
                        path: (args: {id: string}) => `/${args.id}`,
                    },
                },
            },
        };

        test.each([
            {id: 'invalid/path', options: {encodePathArgs: true}},
            {id: 'invalid/path', options: {encodePathArgs: false}},
            {id: '\uDCE2', options: {}},
            {id: '\uDCE2', options: {validationSchema: {type: 'object'}}},
        ])('rejects invalid params before sending a request (%j)', async ({id, options}) => {
            const {api} = getGatewayControllers({root: pathSchema}, {...config, ...options});
            const ctx = generateContext();
            const end = jest.spyOn(ctx, 'end');
            jest.spyOn(ctx, 'create').mockReturnValue(ctx);
            mock.resetHistory();

            await expect(api.rootService.getPath({...params, ctx, args: {id}})).rejects.toEqual({
                error: {
                    status: 400,
                    message: 'Validation failed',
                    code: GatewayErrorCode.INVALID_PARAMS,
                    details: {
                        title: 'Invalid path params',
                        description: 'id',
                    },
                },
                debugHeaders: {},
            });
            expect(mock.history.get).toHaveLength(0);
            expect(end).toHaveBeenCalledTimes(1);
        });

        test('preserves validation schema errors', async () => {
            const {api} = getGatewayControllers(
                {root: pathSchema},
                {...config, validationSchema: {type: 'object', required: ['missing']}},
            );

            await expect(
                api.rootService.getPath({...params, args: {id: 'valid'}}),
            ).rejects.toMatchObject({
                error: {
                    status: 400,
                    message: 'Validation failed',
                    code: GatewayErrorCode.INVALID_PARAMS,
                    details: {
                        title: 'Invalid params',
                        description: "data must have required property 'missing'",
                    },
                },
            });
        });

        test('uses the custom validation schema instead of the default path pattern', async () => {
            const {api} = getGatewayControllers(
                {root: pathSchema},
                {...config, validationSchema: {type: 'object'}},
            );
            mock.onGet('https://example.com/allowed%2Fpath').reply(200, 'allowed');

            const result = await api.rootService.getPath({
                ...params,
                args: {id: 'allowed/path'},
            });

            expect(result.responseData).toBe('allowed');
        });

        test('preserves unrelated errors thrown by the path function', async () => {
            const error = new Error('Path function failed');
            const {api} = getGatewayControllers(
                {
                    root: {
                        rootService: {
                            endpoints,
                            actions: {
                                getPath: {
                                    method: 'GET' as const,
                                    path: () => {
                                        throw error;
                                    },
                                },
                            },
                        },
                    },
                },
                config,
            );

            await expect(api.rootService.getPath(params)).rejects.toBe(error);
        });
    });

    describe('api', () => {
        test('correct call by scope', async () => {
            const {api} = getGatewayControllers({root: rootSchema, example: exampleSchema}, config);
            const res1 = await api.root.rootService.getRoot(params);
            expect(res1.responseData).toBe(testMsgRoot);
            const res2 = await api.example.exampleService.getExample(params);
            expect(res2.responseData).toBe(testMsgExample);
        });

        test('mixed actions in scopes', async () => {
            const {api} = getGatewayControllers({root: rootSchema, example: exampleSchema}, config);
            const res1 = await api.root.rootService.mixedRoot(params);
            expect(res1.responseData).toBe(testMsgRoot);
            const res2 = await api.root.rootService.mixedRootScope(params);
            expect(res2.responseData).toBe(testMsgRoot);
            const res3 = await api.root.rootService.mixedScope(params);
            expect(res3.responseData).toBe(testMsgExample);
        });

        test('mixed actions context', async () => {
            const {api} = getGatewayControllers({root: rootSchema}, config);

            const params1 = {...params, args: {test: 'test1'}};
            const res1 = await api.rootService.mixedInfo(params1);
            expect((res1.responseData as any).data).toStrictEqual(params1.args);
            expect((res1.responseData as any).headers['x-request-id']).toStrictEqual(
                params1.requestId,
            );

            const params2 = {...params, args: {test: 'test2'}, requestId: '222'};
            const res2 = await api.rootService.mixedInfo(params2);
            expect((res2.responseData as any).data).toStrictEqual(params2.args);
            expect((res2.responseData as any).headers['x-request-id']).toStrictEqual(
                params2.requestId,
            );
        });

        test('mixed actions context for simultaneous calls', async () => {
            const {api} = getGatewayControllers({root: rootSchema}, config);

            const params1 = {...params, requestId: 'request1', args: {test: 'data1'}};
            const res1Promise = api.rootService.mixedInfoWithDelay(params1);

            const params2 = {...params, requestId: 'request2', args: {test: 'data2'}};
            const res2Promise = api.rootService.mixedInfo(params2);

            const [res1, res2] = await Promise.all([res1Promise, res2Promise]);

            expect((res1.responseData as any).data).toStrictEqual(params1.args);
            expect((res1.responseData as any).headers['x-request-id']).toStrictEqual(
                params1.requestId,
            );

            expect((res2.responseData as any).data).toStrictEqual(params2.args);
            expect((res2.responseData as any).headers['x-request-id']).toStrictEqual(
                params2.requestId,
            );
        });

        test('without root scheme', async () => {
            const {api} = getGatewayControllers({example: exampleSchema}, config);
            const res2 = await api.example.exampleService.getExample(params);
            expect(res2.responseData).toBe(testMsgExample);
        });

        test('api hosting root service', async () => {
            const {api} = getGatewayControllers({root: rootSchema, example: exampleSchema}, config);
            const res1 = await api.rootService.getRoot(params);
            expect(res1.responseData).toBe(testMsgRoot);
        });

        test('api hosting only root service', async () => {
            const {api} = getGatewayControllers({root: rootSchema, example: exampleSchema}, config);

            const res2 = await api.example.exampleService.getExample(params);
            expect(res2.responseData).toBe(testMsgExample);
            await expect(async () => {
                // @ts-expect-error
                await test.api.exampleService.getExample(params);
            }).rejects.toThrow(TypeError);
        });

        test('override root service', async () => {
            const {api} = getGatewayControllers(
                {root: rootSchema, rootService: overrideRootServiceSchema},
                config,
            );
            const res1 = await api.root.rootService.getRoot(params);
            expect(res1.responseData).toBe(testMsgRoot);

            const res2 = await api.rootService.getRoot(params);
            expect(res2.responseData).toBe(testMsgRoot);

            const res3 = await api.rootService.getRoot.getOverrided(params);
            expect(res3.responseData).toBe(testMsgOverrided);

            const res4 = await api.rootService.overrideService.getOverrided(params);
            expect(res4.responseData).toBe(testMsgOverrided);
        });

        test('type error for undefined', async () => {
            const {api} = getGatewayControllers({root: rootSchema}, config);
            const res1 = await api.root.rootService.getRoot(params);
            expect(res1.responseData).toBe(testMsgRoot);

            await expect(async () => {
                // @ts-expect-error
                await api.rootNotDefined.rootService.getRoot(params);
            }).rejects.toThrow(TypeError);

            await expect(async () => {
                // @ts-expect-error
                await api.root.rootServiceNotDefined.getRoot(params);
            }).rejects.toThrow(TypeError);

            await expect(async () => {
                // @ts-expect-error
                await api.root.rootService.getRootNotDefined(params);
            }).rejects.toThrow(TypeError);
        });

        test('correct if duplicate between scopes', async () => {
            const {api} = getGatewayControllers(
                {root: rootSchema, duplicateRoot: rootSchema},
                config,
            );
            const res1 = await api.root.rootService.getRoot(params);
            expect(res1.responseData).toBe(testMsgRoot);
            const res2 = await api.rootService.getRoot(params);
            expect(res2.responseData).toBe(testMsgRoot);
            const res3 = await api.duplicateRoot.rootService.getRoot(params);
            expect(res3.responseData).toBe(testMsgRoot);
        });

        test('debug body', async () => {
            const headerKey = 'x-api-request-body';
            const {api} = getGatewayControllers({root: rootSchema}, config);
            const msg = 'йцукенгшщзхъфывапролджэёячсмитьбю';

            const args = {message: msg};
            const {
                responseData: res1,
                debugHeaders: {[headerKey]: debug1},
            } = await api.root.rootService.debugBody({
                ...params,
                args,
            });
            expect(debug1).toBe(encodeURIComponent(JSON.stringify(args)));
            expect(res1).toBe(testMsgDebugBody);

            const {
                responseData: res2,
                debugHeaders: {[headerKey]: debug2},
            } = await api.root.rootService.debugBody({
                ...params,
                args: {message: msg + msg},
            });
            expect(debug2).toBe(null);
            expect(res2).toBe(testMsgDebugBody);

            const {
                responseData: res3,
                debugHeaders: {[headerKey]: debug3},
            } = await api.root.rootService.debugBody({
                ...params,
                args: Buffer.from(msg),
            });
            expect(debug3).toBe('[Buffer]');
            expect(res3).toBe(testMsgDebugBody);
        });
    });

    describe('controller', () => {
        test('404', async () => {
            const {controller} = getGatewayControllers({root: rootSchema}, config);
            const req: any = {
                params: {},
            };

            const res: any = {
                status: jest.fn((_) => res),
                send: jest.fn(),
                set: jest.fn(),
            };
            await controller(req, res);
            expect(res.status.mock.calls[0][0]).toBe(404);
            expect(res.send.mock.calls[0][0]).toEqual({
                status: 404,
                code: GatewayErrorCode.UNKNOWN_SERVICE,
                message: 'Unknown service',
            });

            await controller(
                {
                    params: {
                        service: 'rootService',
                        action: '',
                    },
                } as any,
                res,
            );
            expect(res.status.mock.calls[1][0]).toBe(404);
            expect(res.send.mock.calls[1][0]).toEqual({
                status: 404,
                code: GatewayErrorCode.UNKNOWN_SERVICE_ACTION,
                message: 'Unknown service action',
            });
        });

        test('hidden action', async () => {
            const {controller, api} = getGatewayControllers({root: rootSchema}, config);

            const res1 = await api.root.rootService._hiddenAction(params);
            expect(res1.responseData).toBe(testMsgRoot);

            const res: any = {
                status: jest.fn((_) => res),
                send: jest.fn(),
                set: jest.fn(),
            };

            await controller(
                {
                    params: {
                        service: 'rootService',
                        action: '_hiddenAction',
                    },
                } as any,
                res,
            );
            expect(res.status.mock.calls[0][0]).toBe(404);
            expect(res.send.mock.calls[0][0]).toEqual({
                status: 404,
                code: GatewayErrorCode.UNKNOWN_SERVICE_ACTION,
                message: 'Unknown service action',
            });
        });

        test('call action', async () => {
            const {controller} = getGatewayControllers(
                {root: rootSchema, example: exampleSchema},
                config,
            );

            const res: any = {
                status: jest.fn((_) => res),
                send: jest.fn(),
                set: jest.fn(),
            };

            await controller(
                {
                    params: {
                        service: 'rootService',
                        action: 'getRoot',
                    },
                    headers: {},
                    ctx: generateContext(),
                    connection: mockConnection(),
                } as any,
                res,
            );

            expect(res.send.mock.calls[0][0]).toBe(testMsgRoot);

            await controller(
                {
                    params: {
                        scope: 'root',
                        service: 'rootService',
                        action: 'getRoot',
                    },
                    headers: {},
                    ctx: generateContext(),
                    connection: mockConnection(),
                } as any,
                res,
            );
            expect(res.send.mock.calls[1][0]).toBe(testMsgRoot);

            await controller(
                {
                    params: {
                        scope: 'example',
                        service: 'exampleService',
                        action: 'getExample',
                    },
                    headers: {},
                    ctx: generateContext(),
                    connection: mockConnection(),
                } as any,
                res,
            );
            expect(res.send.mock.calls[2][0]).toBe(testMsgExample);
        });

        test('controller actions', async () => {
            const {controller: controller1} = getGatewayControllers(
                {root: rootSchema},
                {
                    ...config,
                    actions: ['root.rootService.getRoot'],
                },
            );

            const res: any = {
                status: jest.fn((_) => res),
                send: jest.fn(),
                set: jest.fn(),
            };

            await controller1(
                {
                    params: {
                        scope: 'root',
                        service: 'rootService',
                        action: 'getRoot',
                    },
                    headers: {},
                    ctx: generateContext(),
                    connection: mockConnection(),
                } as any,
                res,
            );
            expect(res.send.mock.calls[0][0]).toBe(testMsgRoot);

            await controller1(
                {
                    params: {
                        scope: 'root',
                        service: 'rootService',
                        action: 'getAnotherAction',
                    },
                    headers: {},
                    ctx: generateContext(),
                    connection: mockConnection(),
                } as any,
                res,
            );
            expect(res.send.mock.calls[1][0]).toEqual({
                status: 404,
                code: GatewayErrorCode.UNKNOWN_SERVICE_ACTION,
                message: 'Unknown service action',
            });

            const {controller: controller2} = getGatewayControllers(
                {root: rootSchema},
                {
                    ...config,
                    actions: ['root.rootService.*'],
                },
            );

            await controller2(
                {
                    params: {
                        scope: 'root',
                        service: 'rootService',
                        action: 'getAnotherAction',
                    },
                    headers: {},
                    ctx: generateContext(),
                    connection: mockConnection(),
                } as any,
                res,
            );
            expect(res.send.mock.calls[2][0]).toBe(testMsgAnotherAction);
        });

        test('abort rest abortOnClientDisconnect=true', async () => {
            const connection = new EventEmitter();

            const rootSchema = {
                rootService: {
                    serviceName: 'rootService',
                    actions: {
                        getAborted: {
                            path: () => '/aborted',
                            method: 'GET' as const,
                            abortOnClientDisconnect: true,
                        },
                    },
                    endpoints,
                },
            };

            const res: any = {
                status: jest.fn((_) => res),
                send: jest.fn(),
                set: jest.fn(),
            };

            const {controller} = getGatewayControllers(
                {root: rootSchema as any},
                {
                    ...config,
                    onBeforeAction() {
                        connection.emit('close');
                    },
                },
            );

            await controller(
                {
                    params: {
                        service: 'rootService',
                        action: 'getAborted',
                    },
                    headers: {},
                    ctx: generateContext(),
                    connection: connection as any,
                } as any,
                res,
            );

            expect(res.status.mock.calls[0][0]).toEqual(499);
            expect(res.send.mock.calls[0][0]).toMatchObject({
                status: 499,
                code: 'ERR_CANCELED',
                message: 'Запрос был отменен.',
            });
        });

        describe('onBeforeAction response', () => {
            const req = () =>
                ({
                    params: {service: 'rootService', action: 'getRoot'},
                    headers: {},
                    ctx: generateContext(),
                    connection: mockConnection(),
                } as any);

            test('sends a marked response without calling the action', async () => {
                const {controller} = getGatewayControllers(
                    {root: rootSchema},
                    {
                        ...config,
                        onBeforeAction: () =>
                            createBeforeActionResponse({
                                responseData: {mocked: true},
                                responseHeaders: {'x-mock': 'root'},
                            }),
                    },
                );
                const res: any = {
                    status: jest.fn((_) => res),
                    send: jest.fn(),
                    set: jest.fn(),
                };
                mock.resetHistory();

                await controller(req(), res);

                expect(res.send.mock.calls[0][0]).toEqual({mocked: true});
                expect(res.set.mock.calls[0][0]).toEqual({'x-mock': 'root'});
                expect(mock.history.get).toHaveLength(0);
            });

            test('sets empty debug headers when the response has none', async () => {
                const {controller} = getGatewayControllers(
                    {root: rootSchema},
                    {
                        ...config,
                        withDebugHeaders: true,
                        onBeforeAction: () => createBeforeActionResponse({responseData: 'mocked'}),
                    },
                );
                const res: any = {
                    status: jest.fn((_) => res),
                    send: jest.fn(),
                    set: jest.fn(),
                };

                await controller(req(), res);

                expect(res.set.mock.calls[0][0]).toEqual({});
                expect(res.send.mock.calls[0][0]).toBe('mocked');
            });

            test('calls the action for an unmarked object with responseData', async () => {
                const {controller} = getGatewayControllers(
                    {root: rootSchema},
                    {...config, onBeforeAction: () => ({responseData: 'not a mock'})},
                );
                const res: any = {
                    status: jest.fn((_) => res),
                    send: jest.fn(),
                    set: jest.fn(),
                };
                mock.resetHistory();

                await controller(req(), res);

                expect(res.send.mock.calls[0][0]).toBe(testMsgRoot);
                expect(mock.history.get).toHaveLength(1);
            });
        });

        test('pipes stream response to client', async () => {
            mock.onGet('https://example.com/stream').replyOnce(() => [
                200,
                Readable.from(['chunk1', 'chunk2']),
            ]);

            const rootSchema = {
                rootService: {
                    serviceName: 'rootService',
                    actions: {
                        getStream: {
                            path: () => '/stream',
                            method: 'GET' as const,
                            responseType: 'stream' as const,
                        },
                    },
                    endpoints,
                },
            };

            const res: any = new PassThrough();
            res.set = jest.fn();

            const chunks: string[] = [];
            res.on('data', (chunk: Buffer) => chunks.push(chunk.toString()));

            const {controller} = getGatewayControllers({root: rootSchema as any}, config);

            await controller(
                {
                    params: {service: 'rootService', action: 'getStream'},
                    headers: {},
                    ctx: generateContext(),
                    connection: mockConnection(),
                } as any,
                res,
            );
            await finished(res);

            expect(chunks.join('')).toBe('chunk1chunk2');
        });

        test('aborts upstream on client disconnect during stream without logging an error', async () => {
            const upstream = new Readable({read() {}});
            let signal: AbortSignal | undefined;
            mock.onGet('https://example.com/stream').replyOnce((requestConfig) => {
                signal = requestConfig.signal as AbortSignal;
                return [200, upstream];
            });

            const rootSchema = {
                rootService: {
                    serviceName: 'rootService',
                    actions: {
                        getStream: {
                            path: () => '/stream',
                            method: 'GET' as const,
                            responseType: 'stream' as const,
                            abortOnClientDisconnect: true,
                        },
                    },
                    endpoints,
                },
            };

            const connection = new EventEmitter();
            const res: any = new PassThrough();
            res.set = jest.fn();

            const ctx = generateContext();
            const logError = jest.spyOn(ctx, 'logError');

            const {controller} = getGatewayControllers({root: rootSchema as any}, config);

            const done = controller(
                {
                    params: {service: 'rootService', action: 'getStream'},
                    headers: {},
                    ctx,
                    connection,
                } as any,
                res,
            );
            upstream.push('chunk1');
            await once(res, 'data');
            connection.emit('close');
            res.destroy();
            await done;

            expect(signal?.aborted).toBe(true);
            expect(upstream.destroyed).toBe(true);
            expect(logError).not.toHaveBeenCalled();
        });

        test('sends non-stream action result with pipe method via res.send', async () => {
            const data = {value: 1, pipe: () => {}};

            const rootSchema = {
                rootService: {
                    serviceName: 'rootService',
                    actions: {
                        getData: async () => data,
                    },
                    endpoints,
                },
            };

            const res: any = {
                status: jest.fn(() => res),
                send: jest.fn(),
                set: jest.fn(),
            };

            const {controller} = getGatewayControllers({root: rootSchema as any}, config);

            await controller(
                {
                    params: {service: 'rootService', action: 'getData'},
                    headers: {},
                    ctx: generateContext(),
                    connection: mockConnection(),
                } as any,
                res,
            );

            expect(res.send).toHaveBeenCalledWith(data);
        });

        test('abort rest abortOnClientDisconnect=false', async () => {
            const connection = new EventEmitter();

            const rootSchema = {
                rootService: {
                    serviceName: 'rootService',
                    actions: {
                        getAborted: {
                            path: () => '/aborted',
                            method: 'GET' as const,
                            abortOnClientDisconnect: false,
                        },
                    },
                    endpoints,
                },
            };

            const res: any = {
                status: jest.fn((_) => res),
                send: jest.fn(),
                set: jest.fn(),
            };

            const {controller} = getGatewayControllers(
                {root: rootSchema as any},
                {
                    ...config,
                    onBeforeAction() {
                        connection.emit('close');
                    },
                },
            );

            await controller(
                {
                    params: {
                        service: 'rootService',
                        action: 'getAborted',
                    },
                    headers: {},
                    ctx: generateContext(),
                    connection: connection as any,
                } as any,
                res,
            );

            expect(res.send.mock.calls[0][0]).toEqual('aborted');
        });

        test('abort mixed', async () => {
            const connection = new EventEmitter();

            const rootSchema = {
                rootService: {
                    serviceName: 'rootService',
                    actions: {
                        getAborted: {
                            path: () => '/aborted',
                            method: 'GET' as const,
                            abortOnClientDisconnect: false,
                        },
                        mixedAborted: (
                            _a: unknown,
                            _b: unknown,
                            c: {abortSignal?: AbortSignal},
                        ) => {
                            return new Promise((_res, rej) => {
                                c.abortSignal?.addEventListener(
                                    'abort',
                                    () => {
                                        // emulate fetch canceled error
                                        rej({
                                            code: 'ERR_CANCELED',
                                        });
                                    },
                                    {once: true},
                                );

                                connection.emit('close');
                            });
                        },
                    },
                    endpoints,
                },
            };

            const res: any = {
                status: jest.fn((_) => res),
                send: jest.fn(),
                set: jest.fn(),
            };

            const {controller} = getGatewayControllers({root: rootSchema as any}, config);

            await controller(
                {
                    params: {
                        service: 'rootService',
                        action: 'mixedAborted',
                    },
                    headers: {},
                    ctx: generateContext(),
                    connection: connection as any,
                } as any,
                res,
            );

            expect(res.status.mock.calls[0][0]).toEqual(500);
        });
    });

    describe('grpc', () => {
        test('grpc duplicate names', async () => {
            const grpcSchema = {
                rootService: {
                    serviceName: 'test',
                    actions: {
                        getRoot: {
                            protoPath: path.resolve(__dirname, '../testProto/greeter.proto'),
                            protoKey: 'test.v1.Greeter',
                            action: 'SayHello',
                        },
                    },
                    endpoints,
                },
            };
            const grpcSchema2 = {
                rootService: {
                    serviceName: 'test',
                    actions: {
                        getRoot: {
                            protoPath: path.resolve(__dirname, '../testProto/greeter2.proto'),
                            protoKey: 'test.v1.Greeter',
                            action: 'SayHello',
                        },
                    },
                    endpoints,
                },
            };

            const controller = getGatewayControllers(
                {root: grpcSchema, second: grpcSchema2},
                config,
            );
            expect(controller).toBeDefined();
        });

        test('grpc not found actions', async () => {
            const grpcSchema = {
                rootService: {
                    serviceName: 'test',
                    actions: {
                        getRoot: {
                            protoPath: path.resolve(__dirname, '../testProto/greeter.proto'),
                            protoKey: 'test.v1.Greeter',
                            action: 'NotExistAction',
                        },
                    },
                    endpoints,
                },
            };

            const {api} = getGatewayControllers({root: grpcSchema}, config);
            await expect(api.rootService.getRoot(params)).rejects.toMatchObject({
                error: {
                    code: GatewayErrorCode.GRPC_ACTION_NOT_FOUND,
                    status: 400,
                    message: 'Not found action NotExistAction in rootService',
                },
            });
        });
    });

    describe('params failure', () => {
        const failClosedError = {
            status: 500,
            code: GatewayErrorCode.GETTING_PARAMS_FAILED,
        };

        test('rest rejects without sending the request when params throws', async () => {
            mock.resetHistory();
            const {api} = getGatewayControllers(
                {
                    root: {
                        rootService: {
                            serviceName: 'test',
                            actions: {
                                postInfo: {
                                    path: () => '/info',
                                    method: 'POST' as const,
                                    params: () => {
                                        throw new Error('boom');
                                    },
                                },
                            },
                            endpoints,
                        },
                    },
                },
                config,
            );

            await expect(api.rootService.postInfo(params)).rejects.toMatchObject({
                error: failClosedError,
            });
            expect(mock.history.post).toHaveLength(0);
        });

        test('rest sends no body when params returns no value', async () => {
            mock.resetHistory();
            const {api} = getGatewayControllers(
                {
                    root: {
                        rootService: {
                            serviceName: 'test',
                            actions: {
                                postInfo: {
                                    path: () => '/info',
                                    method: 'POST' as const,
                                    // @ts-expect-error emulates a JS consumer breaking the contract
                                    params: () => undefined,
                                },
                            },
                            endpoints,
                        },
                    },
                },
                config,
            );

            // the /info mock fails on an empty body, only the sent request matters here
            await api.rootService.postInfo(params).catch(() => {});
            expect(mock.history.post).toHaveLength(1);
            expect(mock.history.post[0].data).toBeUndefined();
        });

        test('grpc rejects when params throws', async () => {
            const grpcSchema = {
                rootService: {
                    serviceName: 'test',
                    actions: {
                        getRoot: {
                            protoPath: path.resolve(__dirname, '../testProto/greeter.proto'),
                            protoKey: 'test.v1.Greeter',
                            action: 'SayHello',
                            params: () => {
                                throw new Error('boom');
                            },
                        },
                    },
                    endpoints,
                },
            };

            const {api} = getGatewayControllers({root: grpcSchema}, config);
            await expect(api.rootService.getRoot(params)).rejects.toMatchObject({
                error: failClosedError,
                debugHeaders: {'x-request-id': params.requestId},
            });
        });
    });

    describe('GATEWAY_ENDPOINTS_OVERRIDES', () => {
        const OLD_ENV = process.env;

        beforeEach(() => {
            jest.resetModules();
            process.env = {...OLD_ENV};
        });

        afterAll(() => {
            process.env = OLD_ENV;
        });

        test('GATEWAY_ENDPOINTS_OVERRIDES', async () => {
            process.env.GATEWAY_ENDPOINTS_OVERRIDES = JSON.stringify({
                rootService: {
                    endpoint: 'https://overrided.com',
                },
                'example.exampleService': {
                    endpoint: 'https://overrided.example.com',
                },
            });

            mock.onGet('https://overrided.com/root').reply(200, 'IT IS OVERRIDED');
            mock.onGet('https://overrided.example.com/example').reply(
                200,
                'IT IS OVERRIDED EXAMPLE',
            );

            const {api} = getGatewayControllers({root: rootSchema, example: exampleSchema}, config);
            const res1 = await api.root.rootService.getRoot(params);
            expect(res1.responseData).toBe('IT IS OVERRIDED');
            const res2 = await api.example.exampleService.getExample(params);
            expect(res2.responseData).toBe('IT IS OVERRIDED EXAMPLE');
        });

        test('should ignore invalid JSON', async () => {
            process.env.GATEWAY_ENDPOINTS_OVERRIDES = 'invalid JSON';
            const consoleWarnMock = jest.spyOn(console, 'warn').mockImplementation();

            const {api} = getGatewayControllers({root: rootSchema}, config);
            const res1 = await api.root.rootService.getRoot(params);

            expect(res1.responseData).toBe(testMsgRoot);
            expect(consoleWarnMock).toBeCalled();
            expect(consoleWarnMock.mock.calls[0][0]).toBe(
                'Error when parse GATEWAY_ENDPOINTS_OVERRIDES',
            );

            consoleWarnMock.mockRestore();
        });
    });

    describe('Auth Headers', () => {
        const msgResult = 'msg result';

        const mockRequest = jest.fn(() => {
            return [200, msgResult];
        });
        mock.onPost('https://example.com/login').reply(mockRequest);

        const testServiceName = 'testServiceName';
        const getAuthHeadersInAction = jest.fn(({authArgs}: GetAuthHeadersParams) => ({
            token: 'change from config ' + authArgs?.token,
        }));
        const getAuthHeadersInService = jest.fn(({authArgs}: GetAuthHeadersParams) => ({
            token: 'change from service ' + authArgs?.token,
        }));

        const localSchema = {
            localService: {
                serviceName: testServiceName,
                endpoints,
                actions: {
                    login: {
                        path: () => '/login',
                        method: 'POST' as const,
                    },
                    loginCustomGetAuthHeaders: {
                        path: () => '/login',
                        method: 'POST' as const,
                        getAuthHeaders: getAuthHeadersInAction,
                    },
                },
            },
        };

        const localSchemaWithServiceAuth = {
            localService: {
                serviceName: testServiceName,
                endpoints,
                getAuthHeaders: getAuthHeadersInService,
                actions: {
                    login: {
                        path: () => '/login',
                        method: 'POST' as const,
                    },
                    loginCustomGetAuthHeaders: {
                        path: () => '/login',
                        method: 'POST' as const,
                        getAuthHeaders: getAuthHeadersInAction,
                    },
                },
            },
        };

        const localConfig = {
            ...config,
            getAuthHeaders: jest.fn(({authArgs}) => {
                return authArgs;
            }),
        };

        const testHeaders = {
            testHeader: 'testValue',
        };
        const testToket = '123';
        const localParams = {
            ...params,
            headers: testHeaders,
            authArgs: {
                token: testToket,
            },
        };

        afterEach(() => {
            localConfig.getAuthHeaders.mockClear();
            mockRequest.mockClear();
            getAuthHeadersInAction.mockClear();
        });

        test('should send authArgs to getAuthHeaders', async () => {
            const {api} = getGatewayControllers({root: localSchema}, localConfig);
            const res = await api.root.localService.login(localParams);
            expect(res.responseData).toBe(msgResult);
            expect(localConfig.getAuthHeaders.mock.calls[0][0]).toEqual({
                actionType: 'rest',
                serviceName: testServiceName,
                requestHeaders: testHeaders,
                authArgs: {token: testToket},
            });
            expect((mockRequest.mock.calls[0] as any)[0].headers.token).toBe(testToket);

            const res2 = await api.root.localService.login({
                ...params,
                headers: {},
                authArgs: undefined,
            });

            expect(res2.responseData).toBe(msgResult);
            expect(localConfig.getAuthHeaders.mock.calls[1][0]).toEqual({
                actionType: 'rest',
                serviceName: testServiceName,
                requestHeaders: {},
                authArgs: undefined,
            });
            expect((mockRequest.mock.calls[1] as any)[0].headers.token).toBeUndefined();

            const res3 = await api.root.localService.loginCustomGetAuthHeaders(localParams);
            expect(res3.responseData).toBe(msgResult);
            expect((mockRequest.mock.calls[2] as any)[0].headers.token).toBe(
                'change from config ' + testToket,
            );
            expect(getAuthHeadersInAction.mock.calls[0][0]).toEqual({
                actionType: 'rest',
                serviceName: testServiceName,
                requestHeaders: testHeaders,
                authArgs: {token: testToket},
            });
        });

        test('should stay authArgs empty if not set', async () => {
            const {api} = getGatewayControllers({root: localSchema}, localConfig);
            const res = await api.root.localService.login({
                requestId: '111',
                headers: {},
                args: {},
                ctx: generateContext(),
            });
            expect(res.responseData).toBe(msgResult);
            expect(localConfig.getAuthHeaders.mock.calls[0][0]).toEqual({
                actionType: 'rest',
                serviceName: testServiceName,
                requestHeaders: {},
                authArgs: undefined,
            });
            expect((mockRequest.mock.calls[0] as any)[0].headers.token).toBeUndefined();
        });

        test('should use service-level getAuthHeaders when action-level is not defined', async () => {
            getAuthHeadersInService.mockClear();
            localConfig.getAuthHeaders.mockClear();
            mockRequest.mockClear();

            const {api} = getGatewayControllers({root: localSchemaWithServiceAuth}, localConfig);
            const res = await api.root.localService.login(localParams);

            expect(res.responseData).toBe(msgResult);

            expect(getAuthHeadersInService).toHaveBeenCalledTimes(1);
            expect(getAuthHeadersInService.mock.calls[0][0]).toEqual({
                actionType: 'rest',
                serviceName: testServiceName,
                requestHeaders: testHeaders,
                authArgs: {token: testToket},
            });

            expect(localConfig.getAuthHeaders).not.toHaveBeenCalled();

            expect((mockRequest.mock.calls[0] as any)[0].headers.token).toBe(
                'change from service ' + testToket,
            );
        });

        test('should respect authentication hierarchy (action > service > gateway)', async () => {
            getAuthHeadersInAction.mockClear();
            getAuthHeadersInService.mockClear();
            localConfig.getAuthHeaders.mockClear();
            mockRequest.mockClear();

            const {api} = getGatewayControllers({root: localSchemaWithServiceAuth}, localConfig);

            const res1 = await api.root.localService.loginCustomGetAuthHeaders(localParams);
            expect(res1.responseData).toBe(msgResult);
            expect(getAuthHeadersInAction).toHaveBeenCalledTimes(1);
            expect(getAuthHeadersInService).not.toHaveBeenCalled();
            expect(localConfig.getAuthHeaders).not.toHaveBeenCalled();
            expect((mockRequest.mock.calls[0] as any)[0].headers.token).toBe(
                'change from config ' + testToket,
            );

            mockRequest.mockClear();
            getAuthHeadersInAction.mockClear();
            getAuthHeadersInService.mockClear();
            localConfig.getAuthHeaders.mockClear();

            const schemaWithoutServiceAuth = {
                localService: {
                    serviceName: testServiceName,
                    endpoints,
                    actions: {
                        login: {
                            path: () => '/login',
                            method: 'POST' as const,
                        },
                    },
                },
            };

            const {api: api2} = getGatewayControllers(
                {root: schemaWithoutServiceAuth},
                localConfig,
            );
            const res2 = await api2.root.localService.login(localParams);

            expect(res2.responseData).toBe(msgResult);
            expect(getAuthHeadersInAction).not.toHaveBeenCalled();
            expect(getAuthHeadersInService).not.toHaveBeenCalled();
            expect(localConfig.getAuthHeaders).toHaveBeenCalledTimes(1);
            expect((mockRequest.mock.calls[0] as any)[0].headers.token).toBe(testToket);
        });

        test('should use service-level getAuthArgs', async () => {
            const getAuthArgsInService = jest.fn((_req: any, _res: any) => ({
                token: 'service-token',
                serviceData: 'service-data',
            }));

            const schemaWithServiceAuthArgs = {
                localService: {
                    serviceName: testServiceName,
                    endpoints,
                    getAuthArgs: getAuthArgsInService,
                    actions: {
                        login: {
                            path: () => '/login',
                            method: 'POST' as const,
                        },
                    },
                },
            };

            const gatewayGetAuthArgs = jest.fn((_req: any, _res: any) => ({
                token: 'gateway-token',
            }));

            const {controller} = getGatewayControllers(
                {root: schemaWithServiceAuthArgs},
                {
                    ...localConfig,
                    getAuthArgs: gatewayGetAuthArgs,
                },
            );

            const res: any = {
                status: jest.fn((_) => res),
                send: jest.fn(),
                set: jest.fn(),
                locals: {},
            };

            await controller(
                {
                    params: {
                        service: 'localService',
                        action: 'login',
                    },
                    headers: {},
                    ctx: generateContext(),
                    connection: mockConnection(),
                } as any,
                res,
            );

            expect(getAuthArgsInService).toHaveBeenCalledTimes(1);

            expect(gatewayGetAuthArgs).not.toHaveBeenCalled();

            expect((mockRequest.mock.calls[0] as any)[0].headers.token).toBe('service-token');
            expect((mockRequest.mock.calls[0] as any)[0].headers.serviceData).toBe('service-data');
        });

        test('should use getAuthArgs if call controller', async () => {
            const getAuthArgs = (_req: any, res: any) => ({token: res.locals.token});
            const {controller} = getGatewayControllers(
                {root: localSchema},
                {
                    ...localConfig,
                    getAuthArgs,
                },
            );
            const res: any = {
                status: jest.fn((_) => res),
                send: jest.fn(),
                set: jest.fn(),
                locals: {
                    token: '777',
                },
            };
            await controller(
                {
                    params: {
                        service: 'localService',
                        action: 'login',
                    },
                    headers: {},
                    ctx: generateContext(),
                    connection: mockConnection(),
                } as any,
                res,
            );

            expect(res.send.mock.calls[0][0]).toBe(msgResult);
            expect((mockRequest.mock.calls[0] as any)[0].headers.token).toBe('777');

            await controller(
                {
                    params: {
                        service: 'localService',
                        action: 'loginCustomGetAuthHeaders',
                    },
                    headers: {},
                    ctx: generateContext(),
                    connection: mockConnection(),
                } as any,
                res,
            );
            expect(res.send.mock.calls[1][0]).toBe(msgResult);
            expect((mockRequest.mock.calls[1] as any)[0].headers.token).toBe(
                'change from config 777',
            );
        });
    });

    describe('config', () => {
        const proxyHeaders: ProxyHeadersFunction = (headers, _type, extra) => {
            return {...headers, ...extra};
        };

        test('extra arg for REST action', async () => {
            const {api} = getGatewayControllers(
                {example: exampleSchema},
                {
                    ...config,
                    proxyDebugHeaders: proxyHeaders,
                },
            );

            const res = await api[EXAMPLE_SCHEMA_SERVICE_NAME].exampleService[
                EXAMPLE_SCHEMA_ACTION_NAME
            ](params);

            expect(res.debugHeaders['service']).toBe(EXAMPLE_SCHEMA_SERVICE_NAME);
            expect(res.debugHeaders['action']).toBe(EXAMPLE_SCHEMA_ACTION_NAME);

            expect(res.debugHeaders['protopath']).toBe(undefined);
            expect(res.debugHeaders['protokey']).toBe(undefined);
        });
    });
});
