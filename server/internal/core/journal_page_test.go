package core

import (
	"bytes"
	"testing"

	"google.golang.org/protobuf/proto"

	v1 "git.sourcecraft.dev/drflamov/coffeechat/server/gen/coffeechat/v1"
)

func TestGroupSendPage(t *testing.T) {
	ctx := t.Context()
	s := intervalStore{rows: map[string][]byte{}}
	group, join, id := authRandom(16), authRandom(16), authRandom(16)
	m := membership{Device: id, JoinID: join, JoinSeq: 1}
	g := room{Owner: id, Epoch: 1, NextSeq: 2, Members: []membership{m}}
	if err := authWrite(ctx, s, groupKind, group, g, nil); err != nil {
		t.Fatal(err)
	}
	send := func(n byte, p *v1.GroupProgress) (*delivery, error) {
		e := &v1.Envelope{GroupId: group, SenderDevice: id, MessageId: bytes.Repeat([]byte{n}, 16), Kind: v1.EntryKind_ENTRY_KIND_APPLICATION, Epoch: 1, MlsMessage: []byte{n}}
		raw, err := proto.Marshal(e)
		if err != nil {
			t.Fatal(err)
		}
		return appendGroupMessage(ctx, s, e, raw, authHash(raw), p)
	}
	for _, bad := range []*v1.GroupProgress{{JoinId: join}, {JoinId: authRandom(16), AfterSeq: 1}, {JoinId: join, AfterSeq: 2}} {
		if _, err := send(2, bad); err == nil {
			t.Fatal("accepted invalid interval")
		}
	}
	p := &v1.GroupProgress{JoinId: join, AfterSeq: 1}
	for n := byte(2); n <= pageSize+2; n++ {
		out, err := send(n, p)
		if err != nil {
			t.Fatal(err)
		}
		if out.ack.Seq != uint64(n) {
			t.Fatal(out.ack)
		}
		if n > pageSize+1 {
			if out.page != nil {
				t.Fatal("oversized page")
			}
			continue
		}
		if len(out.page.GetEntries()) != int(n)-1 || out.page.HasMore {
			t.Fatal(out.page)
		}
		for i, entry := range out.page.Entries {
			if entry.Seq != uint64(i+2) || !bytes.Equal(entry.Envelope.MlsMessage, []byte{byte(i + 2)}) {
				t.Fatal(entry)
			}
		}
	}
	if retry, err := send(2, p); err != nil || retry.page != nil || retry.ack.Seq != 2 {
		t.Fatal(retry, err)
	}
}
