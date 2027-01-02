import asyncio

async def pipe(reader,writer):
    try:
        while buf:=await reader.read(65536):
            writer.write(buf)
            await writer.drain()
    finally:
        writer.close()

async def relay(reader,writer):
    upstream,out=await asyncio.open_connection('127.0.0.1',7880)
    await asyncio.gather(pipe(reader,out),pipe(upstream,writer),return_exceptions=True)

async def main():
    server=await asyncio.start_server(relay,'127.0.0.1',18780)
    async with server:
        await server.serve_forever()

if __name__=='__main__':
    asyncio.run(main())
