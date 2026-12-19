"""Control WebSocket (PROTOCOL.md). STUB: ios-control replaces this."""
async def control_ws(ws, device):
    await ws.accept()
    await ws.send_json({"t": "status", "state": "ready", "message": None})
    while True:
        msg = await ws.receive_json()
        hid = await device.hid()
        await hid.log_message(msg)
