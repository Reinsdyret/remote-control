"""Video WebSocket (PROTOCOL.md). STUB: ios-stream replaces this."""
async def video_ws(ws, device, mock: bool):
    await ws.accept()
    await ws.send_json({"t": "status", "state": "error", "message": "Video er ikke laget ennå"})
    await ws.close()
