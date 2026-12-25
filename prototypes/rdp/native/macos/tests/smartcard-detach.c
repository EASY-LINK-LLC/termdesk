// Exercise the patched channel worker without a server, PC/SC or a physical card.
#include <assert.h>
#include "devman.c"
#undef TAG
static UINT resume_card(DEVMAN*, RDPDR_DEVICE*, rdpContext*);
#define devman_load_device_service resume_card
#include "rdpdr_main.c"
#undef devman_load_device_service

static UINT32 removed, completed;
static unsigned releases, confirmations, failures, attaches;
static DEVICE resumed;
static UINT keep_device(RdpdrClientContext* context, size_t count, const uint32_t ids[])
{
    // Simulate a successful transport write but no local removal.
    return CHANNEL_RC_OK;
}

static UINT release_card(DEVICE* device)
{
    releases++;
    return CHANNEL_RC_OK;
}

static UINT resume_card(DEVMAN* manager, RDPDR_DEVICE* config, rdpContext* context)
{
    assert(config->Type == RDPDR_DTYP_SMARTCARD);
    resumed = (DEVICE){ 0 };
    resumed.type = config->Type;
    resumed.Free = release_card;
    return devman_register_device(manager, &resumed);
}

static void result(BOOL attach, BOOL success)
{
    if (attach) { assert(success); attaches++; return; }
    if (success) confirmations++;
    else failures++;
}

static UINT VCAPITYPE write_packet(LPVOID init, DWORD handle, LPVOID data, ULONG length, LPVOID user)
{
    wStream* s = user;
    assert(length >= 12 && Stream_SetPosition(s, 0));
    assert(Stream_Get_UINT16(s) == RDPDR_CTYP_CORE);
    const UINT16 type = Stream_Get_UINT16(s);
    if (type == PAKID_CORE_DEVICELIST_REMOVE)
    {
        assert(Stream_Get_UINT32(s) == 1);
        removed = Stream_Get_UINT32(s);
    }
    else
    {
        assert(type == PAKID_CORE_DEVICE_IOCOMPLETION && length >= 16);
        assert(Stream_Get_UINT32(s) == removed);
        completed = Stream_Get_UINT32(s);
        assert(Stream_Get_UINT32(s) != 0);
    }
    Stream_Release(s);
    return CHANNEL_RC_OK;
}

static UINT request(rdpdrPlugin* plugin, UINT32 id, UINT32 completion)
{
    wStream* s = StreamPool_Take(plugin->pool, 64);
    assert(s);
    Stream_Write_UINT16(s, RDPDR_CTYP_CORE);
    Stream_Write_UINT16(s, PAKID_CORE_DEVICE_IOREQUEST);
    Stream_Write_UINT32(s, id);
    Stream_Write_UINT32(s, 0);
    Stream_Write_UINT32(s, completion);
    Stream_Write_UINT32(s, IRP_MJ_DEVICE_CONTROL);
    Stream_Write_UINT32(s, 0);
    Stream_Zero(s, 32);
    Stream_SealLength(s);
    Stream_ResetPosition(s);
    const UINT rc = rdpdr_process_receive(plugin, s);
    Stream_Release(s);
    return rc;
}

int main(void)
{
    rdpdrPlugin plugin = { 0 };
    plugin.log = WLog_Get("test.detach");
    plugin.state = RDPDR_CHANNEL_STATE_READY;
    plugin.pool = StreamPool_New(TRUE, 256);
    plugin.devman = devman_new(&plugin);
    plugin.clientExtendedPDU = plugin.serverExtendedPDU = RDPDR_DEVICE_REMOVE_PDUS;
    plugin.channelEntryPoints.pVirtualChannelWriteEx = write_packet;
    plugin.context.handle = &plugin;
    plugin.context.RdpdrUnregisterDevice = rdpdr_unregister_device;
    plugin.context.SmartcardResult = result;
    DEVICE card = { 0 };
    card.type = RDPDR_DTYP_SMARTCARD;
    card.Free = release_card;
    for (UINT32 id = 1; id <= 3; id++)
    {
        card.id = id;
        assert(ListDictionary_Add(plugin.devman->devices, (void*)(uintptr_t)id, &card));
        if (id > 1) {
            assert(request(&plugin, id - 1, 50 + id) == CHANNEL_RC_OK && completed == 50 + id);
            assert(devman_get_device_by_type(plugin.devman, RDPDR_DTYP_SMARTCARD) == &card);
        }
        td_change_card(&plugin, FALSE);
        assert(releases == id && confirmations == id && removed == id);
        assert(!devman_get_device_by_type(plugin.devman, RDPDR_DTYP_SMARTCARD));
        const UINT rc = request(&plugin, id, 10 + id);
        if (rc != CHANNEL_RC_OK) {
            fprintf(stderr, "FAIL late request returned fatal channel error %u after successful removal\n", rc);
            return 1;
        }
        assert(completed == 10 + id);
    }
    assert(request(&plugin, 99, 999) == ERROR_DEV_NOT_EXIST);
    card.id = 4;
    assert(ListDictionary_Add(plugin.devman->devices, (void*)(uintptr_t)card.id, &card));
    plugin.context.RdpdrUnregisterDevice = keep_device;
    td_change_card(&plugin, FALSE);
    assert(failures == 1 && confirmations == 3 && releases == 3);
    wStream* reply = StreamPool_Take(plugin.pool, 16);
    Stream_Write_UINT16(reply, RDPDR_CTYP_CORE);
    Stream_Write_UINT16(reply, PAKID_CORE_DEVICE_REPLY);
    Stream_Write_UINT32(reply, card.id);
    Stream_Write_UINT32(reply, 0);
    Stream_SealLength(reply);
    Stream_ResetPosition(reply);
    assert(rdpdr_process_receive(&plugin, reply) == CHANNEL_RC_OK);
    Stream_Release(reply);
    assert(plugin.cardEndpoint == 4 && attaches == 1);
    plugin.capabilities[CAP_SMARTCARD_TYPE] = TRUE;
    plugin.context.RdpdrUnregisterDevice = rdpdr_unregister_device;
    for (unsigned i = 0; i < 3; i++) {
        td_change_card(&plugin, FALSE);
        assert(releases == 4 + i && removed == 3);
        assert(!devman_get_device_by_id(plugin.devman, 4));
        removed = 4;
        assert(request(&plugin, 4, 70 + i) == CHANNEL_RC_OK && completed == 70 + i);
        removed = 3;
        td_change_card(&plugin, TRUE);
        assert(attaches == 2 + i && resumed.id == 4);
        assert(devman_get_device_by_id(plugin.devman, 4) == &resumed);
    }
    devman_free(plugin.devman);
    StreamPool_Free(plugin.pool);
    puts("PASS smartcard detach: late I/O rejected without channel failure, reattach isolated, unknown device preserved");
    return 0;
}
