package main

import (
	"io"
	"log/slog"
	"testing"

	"github.com/ethereum/go-ethereum/common"

	"github.com/Papi94/frog-farm-xyz/backend/internal/indexer/config"
	"github.com/Papi94/frog-farm-xyz/backend/internal/indexer/indexertest"
	"github.com/Papi94/frog-farm-xyz/backend/internal/indexer/store"
)

func TestStartBYO(t *testing.T) {
	logger := slog.New(slog.NewTextHandler(io.Discard, nil))
	st, err := store.Open(t.TempDir(), store.Meta{ChainID: 31337, Factory: indexertest.Factory, StartBlock: 1}, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	errc := make(chan error, 1)

	var cfg config.Config
	cfg.ChainID = 31337
	stop, err := startBYO(cfg, st, indexertest.NewFakeGrants(), nil, nil, logger, errc)
	if err != nil {
		t.Fatal(err)
	}
	stop() // byoIngest off: nothing to stop

	// An ephemeral loopback port, so the test never collides with a running indexer.
	cfg.BYOIngest = &config.BYOIngest{
		Listen: "127.0.0.1:0", SignerPerMinute: 12, SignerBurst: 6, MaxSigners: 360, GlobalPerMinute: 300, GlobalBurst: 60,
		HouseOperators: []common.Address{common.HexToAddress("0x8959000000000000000000000000000000d05b00")},
	}
	stop, err = startBYO(cfg, st, indexertest.NewFakeGrants(), nil, nil, logger, errc)
	if err != nil {
		t.Fatal(err)
	}
	stop()
	cfg.BYOIngest.HouseOperators = nil
	if _, err := startBYO(cfg, st, indexertest.NewFakeGrants(), nil, nil, logger, errc); err == nil {
		t.Fatal("started without house operators")
	}
}
