"""Exercise real packaged HTTP/SSE transport with local fixture data only."""
import asyncio
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import threading

from kernel.messages import UserMessage
from provider.base import ModelConfig
from provider.openai_chat import OpenAIChatProvider
from provider.openai_responses import OpenAIResponsesProvider
from provider.anthropic_messages import AnthropicMessagesProvider


def event(data):
    return ("event: " + data.get("type", "message") + "\ndata: " + json.dumps(data) + "\n\n").encode()


class Fixture(BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def do_POST(self):
        request = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        if request.get("model") != "packaged-network-fixture":
            self.send_error(400)
            return
        if self.path.endswith("/chat/completions"):
            chunks = [{"choices": [{"delta": {"content": "network-ok"}, "finish_reason": None}]},
                      {"choices": [{"delta": {}, "finish_reason": "stop"}]}]
            body = b"".join(map(event, chunks)) + b"data: [DONE]\n\n"
        elif self.path.endswith("/responses"):
            chunks = [{"type": "response.output_text.delta", "delta": "network-ok"},
                      {"type": "response.completed", "response": {"id": "fixture", "status": "completed", "output": []}}]
            body = b"".join(map(event, chunks))
        elif self.path.endswith("/messages"):
            chunks = [{"type": "message_start", "message": {"id": "fixture", "role": "assistant", "content": [], "usage": {"input_tokens": 1, "output_tokens": 0}}},
                      {"type": "content_block_start", "index": 0, "content_block": {"type": "text", "text": ""}},
                      {"type": "content_block_delta", "index": 0, "delta": {"type": "text_delta", "text": "network-ok"}},
                      {"type": "content_block_stop", "index": 0},
                      {"type": "message_delta", "delta": {"stop_reason": "end_turn"}, "usage": {"output_tokens": 1}},
                      {"type": "message_stop"}]
            body = b"".join(map(event, chunks))
        else:
            self.send_error(404)
            return
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)
        self.wfile.flush()


async def check(base_url):
    for adapter in (OpenAIChatProvider, OpenAIResponsesProvider, AnthropicMessagesProvider):
        config = ModelConfig(model="packaged-network-fixture", base_url=base_url,
                             api_key="local-fixture-only", timeout_s=5, output_idle_timeout_s=5)
        final = None
        async for chunk in adapter().call(config, [UserMessage(content="local fixture")]):
            if chunk.finish:
                final = chunk.message
        assert final is not None and final.content == "network-ok", adapter.__name__


if __name__ == "__main__":
    server = ThreadingHTTPServer(("127.0.0.1", 0), Fixture)
    thread = threading.Thread(target=server.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True)
    thread.start()
    try:
        asyncio.run(check("http://127.0.0.1:" + str(server.server_port) + "/v1"))
        print("PASS: packaged Python HTTP/SSE model transport, three protocols, loopback fixtures only")
    finally:
        server.shutdown()
        server.server_close()
        thread.join(5)
        assert not thread.is_alive(), "model fixture server cleanup unconfirmed"
