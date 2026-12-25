import {parseRestError} from './parse-error';

describe('parseRestError', () => {
    test.each([
        {
            error: {response: {status: 404, statusText: 'Not Found'}, status: 502},
            status: 404,
            title: '404 Not Found',
        },
        {error: {response: {}, status: 502}, status: 502, title: '502'},
        {error: {response: {}}, status: 500, title: '500'},
    ])('returns status $status for $error', ({error, status, title}) => {
        expect(parseRestError(error)).toMatchObject({status, details: {title}});
    });
});
