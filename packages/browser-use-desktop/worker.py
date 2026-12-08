"""Browser Use execution only; model loops live in the Node service."""
import asyncio
import base64
import contextlib
import json
import os
import sys
import traceback
from pathlib import Path

PROTOCOL = sys.stdout
sys.stdout = sys.stderr
os.environ.update(ANONYMIZED_TELEMETRY='false', BH_TELEMETRY='0', BROWSER_USE_AUTO_LOGIN='false')
from browser_use import Browser
from browser_use.repl import Repl
from browser_use.browser.browser import _daemon_request
from desktop_interface import INTERFACE_MODE, identity


def emit(**value):
    PROTOCOL.write(json.dumps(value, ensure_ascii=False, default=str) + '\n')
    PROTOCOL.flush()


class Application:
    def __init__(self):
        self.browser = self.repl = self.running = None
        self.workspace = None
        self.config = {}
        self.env = {}
        self.stopping = False

    async def connect(self, config):
        self.config = config
        if self.browser is None:
            self.browser = Browser(cdp_url=config['cdpUrl'], keep_alive=True)
        self.env = await self.browser.start()
        self.env['BU_BRIDGE_CONFIG'] = str(Path(config['dataRoot']) / 'runtime.json')
        return {'connected': True, 'interface': identity()}

    async def select(self, target):
        if not target:
            return
        current = await asyncio.to_thread(_daemon_request, self.browser.name, {'meta':'current_tab'})
        if current.get('targetId') != target:
            attached = await asyncio.to_thread(self.browser._cdp(), 'Target.attachToTarget', targetId=target, flatten=True)
            await asyncio.to_thread(_daemon_request, self.browser.name, {'meta':'set_session','session_id':attached['sessionId'],'target_id':target})
        await asyncio.to_thread(self.browser._cdp(), 'Page.bringToFront')
        self.browser._agent_tab = target

    async def execute(self, req):
        return await self._execute(req, req['code'])

    async def agent(self, req):
        fn = req.get('fn')
        if fn not in ('observe', 'interact', 'inspect'):
            raise ValueError('Unknown agent operation')
        args = req.get('args', {})
        if not isinstance(args, dict):
            raise ValueError('Agent arguments must be an object')
        # repr(JSON) safely embeds booleans/null and arbitrary string contents.
        code = f"__import__('executor_ops').{fn}(globals(), **__import__('json').loads({json.dumps(args)!r}))"
        # exec prints the last expression but returns value=None; eval returns
        # its JSON serialization. The expression itself is fixed runtime code.
        result = await self._execute(req, code, op='eval')
        if not result.get('error'):
            value = result.get('value')
            if isinstance(value, str):
                value = json.loads(value)
            if not isinstance(value, dict):
                raise ValueError('Agent operation returned no structured result')
            result['value'] = value
        return result

    async def _execute(self, req, code, op='exec'):
        workspace = Path(req['workspace']).resolve()
        allowed = Path(self.config['dataRoot']).resolve()
        if not workspace.is_relative_to(allowed):
            raise ValueError('Invalid browser workspace')
        workspace.mkdir(parents=True, exist_ok=True)
        restarted = self.repl is None or self.workspace != workspace
        if restarted:
            if self.repl:
                await self.repl.close()
            self.workspace = workspace
            self.repl = Repl(workspace, self.env, mode=INTERFACE_MODE, reattach=self.browser.reattach,
                             highlight_actions=self.config.get('highlightActions', True))
        await self.select(req.get('targetId'))
        result = await self.repl.call(op, code, min(float(req.get('timeout', 30)), 120))
        images = []
        for i, item in enumerate(result.get('images', [])):
            if isinstance(item, dict) and item.get('data'):
                p = workspace / f'screenshot-{self.repl.n}-{i}.png'
                p.write_bytes(base64.b64decode(item['data']))
                images.append({'path': str(p), 'mimeType':item.get('media_type','image/png'), **({'metadata':item['metadata']} if 'metadata' in item else {})})
        result['images'] = images
        result['interface'] = identity()
        result['replRestarted'] = restarted
        return result

    async def stop(self):
        task = self.running
        if task and not task.done():
            task.cancel()
        if self.repl:
            await self.repl.close()
            self.repl = None
        if task:
            with contextlib.suppress(asyncio.CancelledError, Exception):
                await task
        return {'stopped': True}

    async def close(self):
        await self.stop()
        if self.browser:
            await self.browser.stop()


app = Application()


async def command(req):
    try:
        op = req['op']
        if op == 'connect':
            result = await app.connect(req['config'])
        elif op in ('exec', 'agent'):
            if app.running:
                raise RuntimeError('Browser execution is busy')
            task = app.running = asyncio.create_task(app.agent(req) if op == 'agent' else app.execute(req))
            try:
                result = await task
            except asyncio.CancelledError:
                result = {'error':'Browser execution stopped', 'cancelled':True, 'images':[]}
            finally:
                if app.running is task:
                    app.running = None
        elif op == 'stop':
            result = await app.stop()
        elif op == 'shutdown':
            app.stopping = True
            await app.close()
            result = {'stopped':True}
        else:
            raise ValueError('Unknown worker operation: '+op)
        emit(id=req['id'],result=result)
    except Exception as e:
        traceback.print_exc(file=sys.stderr)
        emit(id=req.get('id'),error=f'{type(e).__name__}: {e}')


async def main():
    tasks = set()
    while not app.stopping:
        line = await asyncio.to_thread(sys.stdin.readline)
        if not line:
            break
        try:
            req = json.loads(line)
        except ValueError:
            continue
        task = asyncio.create_task(command(req))
        tasks.add(task)
        task.add_done_callback(tasks.discard)
    await app.close()


if __name__ == '__main__':
    try:
        asyncio.run(main())
    except (KeyboardInterrupt, BrokenPipeError):
        pass
