// Command catalog generates the one copy catalog from the Go journal templates (package internal/catalog). Run it
// from backend/:
//
//	go run ./cmd/catalog          # write ../schemas/reports/catalog.json, internal/report/catalog.json, and the
//	                              # want of every case in ../schemas/reports/render-vectors.json
//	go run ./cmd/catalog -check   # fail if any of the three differs from what the templates make
package main

import (
	"bytes"
	"flag"
	"fmt"
	"os"
	"path/filepath"

	"github.com/Papi94/frog-farm-xyz/backend/internal/catalog"
)

func main() {
	check := flag.Bool("check", false, "fail if a generated file is out of date instead of writing it")
	root := flag.String("root", "..", "the repository root, relative to the working directory")
	flag.Parse()
	if err := run(*root, *check); err != nil {
		fmt.Fprintln(os.Stderr, "catalog:", err)
		os.Exit(1)
	}
}

func run(root string, check bool) error {
	files, err := catalog.Generate(root)
	if err != nil {
		return err
	}
	stale := 0
	for _, f := range files {
		old, err := os.ReadFile(f.Path)
		if err != nil && !os.IsNotExist(err) {
			return err
		}
		if bytes.Equal(old, f.Data) {
			continue
		}
		if check {
			fmt.Fprintf(os.Stderr, "catalog: %s is out of date; run go run ./cmd/catalog from backend/\n", filepath.Clean(f.Path))
			stale++
			continue
		}
		if err := os.WriteFile(f.Path, f.Data, 0o644); err != nil {
			return err
		}
		fmt.Println("wrote", filepath.Clean(f.Path))
	}
	if stale > 0 {
		return fmt.Errorf("%d generated files are out of date", stale)
	}
	return nil
}
