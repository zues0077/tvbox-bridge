"""One persistent Spider per process; stdout contains framed RPC responses only."""
import contextlib
import importlib.util
import inspect
import json
import sys
import traceback

rpc_output = sys.stdout
sys.stdout = sys.stderr
spider = None


def invoke(method, params):
    global spider
    if method == 'load':
        filename = params['file']
        sys.path.insert(0, str(__import__('pathlib').Path(filename).parent))
        spec = importlib.util.spec_from_file_location('tvbox_source', filename)
        module = importlib.util.module_from_spec(spec)
        sys.modules[spec.name] = module
        spec.loader.exec_module(module)
        spider = module.Spider()
        return {'dependencies': spider.getDependence() if hasattr(spider, 'getDependence') else []}
    if spider is None:
        raise RuntimeError('Python source has not been loaded')
    if method == 'init':
        if hasattr(spider, 'init'):
            spider.init(params.get('ext', ''))
        return {'ok': True}
    args = {
        'homeContent': lambda: [params.get('filter', True)],
        'homeVideoContent': lambda: [],
        'categoryContent': lambda: [params['tid'], str(params.get('pg', 1)), params.get('filter', True), params.get('extend', {})],
        'searchContent': lambda: [params['wd'], params.get('quick', False), str(params.get('pg', 1))],
        'detailContent': lambda: [[str(params['id'])]],
        'playerContent': lambda: [params.get('flag', ''), params['id'], params.get('vipFlags', [])],
        'localProxy': lambda: [params],
        'action': lambda: [params['action']],
    }
    if method not in args or not hasattr(spider, method):
        if method == 'homeVideoContent':
            return {'list': []}
        raise RuntimeError('Python source does not implement ' + method)
    target = getattr(spider, method)
    call_args = args[method]()
    # Both two-argument and paginated search methods exist in TVBox sources.
    signature = inspect.signature(target)
    if not any(p.kind == inspect.Parameter.VAR_POSITIONAL for p in signature.parameters.values()):
        positional = [p for p in signature.parameters.values() if p.kind in (inspect.Parameter.POSITIONAL_ONLY, inspect.Parameter.POSITIONAL_OR_KEYWORD)]
        call_args = call_args[:len(positional)]
    result = target(*call_args)
    if isinstance(result, str):
        with contextlib.suppress(ValueError):
            return json.loads(result)
    if method == 'localProxy' and isinstance(result, (list, tuple)) and len(result) >= 3:
        import base64
        body = result[2]
        if isinstance(body, bytes):
            return {'code': result[0], 'type': result[1], 'body': base64.b64encode(body).decode(), 'base64': True,
                    'headers': result[3] if len(result) > 3 else {}}
    return result


for line in sys.stdin:
    request = {}
    try:
        request = json.loads(line)
        result = invoke(request['method'], request.get('params', {}))
        response = {'id': request['id'], 'data': result}
    except Exception as error:
        traceback.print_exc(file=sys.stderr)
        response = {'id': request.get('id'), 'error': str(error), 'errorType': type(error).__name__}
    rpc_output.write(json.dumps(response, ensure_ascii=False) + '\n')
    rpc_output.flush()
