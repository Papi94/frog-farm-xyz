package main

import (
	"context"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"time"

	"github.com/Papi94/frog-farm-xyz/backend/internal/indexer/config"
	"github.com/Papi94/frog-farm-xyz/backend/internal/indexer/ingest"
	"github.com/Papi94/frog-farm-xyz/backend/internal/indexer/store"
)

// startBYO serves the BYO ingest on its own loopback listener when the config has byoIngest, sending the server's
// exit to errc. It returns the function that shuts the server down, which does nothing when byoIngest is off.
func startBYO(cfg config.Config, st *store.Store, grants ingest.GrantReader, code ingest.CodeReader,
	metrics *ingest.Metrics, logger *slog.Logger, errc chan<- error) (func(), error) {
	bc, ok := cfg.BYOConfig()
	if !ok {
		return func() {}, nil
	}
	bc.ChainTimeout = 10 * time.Second
	bc.Metrics = metrics
	bc.Code = code
	h, err := ingest.NewBYO(bc, st, grants, logger)
	if err != nil {
		return nil, err
	}
	ln, err := net.Listen("tcp", cfg.BYOIngest.Listen)
	if err != nil {
		return nil, fmt.Errorf("BYO ingest listener: %w", err)
	}
	srv := newServer(http.TimeoutHandler(h, handlerTimeout,
		`{"schemaVersion":"1","status":"retry","code":"unavailable","retryAfterSeconds":30}`))
	go func() {
		// The other servers and the follower share errc's buffer; never block on it after run has returned.
		select {
		case errc <- serve(srv, ln, "BYO ingest"):
		default:
		}
	}()
	logger.Info("BYO ingest started", "listen", cfg.BYOIngest.Listen, "houseOperators", len(bc.HouseOperators))
	return func() {
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		_ = srv.Shutdown(ctx)
	}, nil
}
