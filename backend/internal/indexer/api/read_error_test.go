package api_test

import (
	"go/ast"
	"go/parser"
	"go/token"
	"slices"
	"strconv"
	"testing"
)

func TestReadErrorSchema(t *testing.T) {
	schema := compileByID(t, "indexer/read-error.v1.schema.json")
	for _, code := range emittedReadErrorCodes(t) {
		t.Run(code, func(t *testing.T) {
			if err := schema.Validate(map[string]any{"error": code}); err != nil {
				t.Fatal(err)
			}
		})
	}
	for _, invalid := range []map[string]any{
		{"error": "unknown-summary-error"},
		{"error": "summary-busy", "message": "Please wait."},
		{},
	} {
		if err := schema.Validate(invalid); err == nil {
			t.Errorf("accepted invalid error body: %v", invalid)
		}
	}
}

// Read errors are the third argument to fail. The opt-in summary also forwards the codes returned by
// its two builders, including the byte-limit refusal. Read their return values at the source.
func emittedReadErrorCodes(t *testing.T) []string {
	t.Helper()
	codes := map[string]bool{}
	for _, name := range []string{"api.go", "gate.go", "summary_verification.go"} {
		fset := token.NewFileSet()
		f, err := parser.ParseFile(fset, name, nil, 0)
		if err != nil {
			t.Fatal(err)
		}
		add := func(expr ast.Expr) {
			lit, ok := expr.(*ast.BasicLit)
			if !ok || lit.Kind != token.STRING {
				t.Fatalf("%s: account for this read-error expression", fset.Position(expr.Pos()))
			}
			code, err := strconv.Unquote(lit.Value)
			if err != nil {
				t.Fatal(err)
			}
			if code != "" {
				codes[code] = true
			}
		}
		ast.Inspect(f, func(node ast.Node) bool {
			call, ok := node.(*ast.CallExpr)
			if !ok {
				return true
			}
			id, ok := call.Fun.(*ast.Ident)
			if !ok || id.Name != "fail" {
				return true
			}
			if code, ok := call.Args[2].(*ast.Ident); ok && name == "summary_verification.go" && code.Name == "code" {
				return true // Handled below.
			}
			add(call.Args[2])
			return true
		})
		if name == "summary_verification.go" {
			for _, decl := range f.Decls {
				fn, ok := decl.(*ast.FuncDecl)
				if !ok || (fn.Name.Name != "buildVerifiedSummary" && fn.Name.Name != "encodeVerifiedSummary") {
					continue
				}
				ast.Inspect(fn.Body, func(node ast.Node) bool {
					ret, ok := node.(*ast.ReturnStmt)
					if ok && len(ret.Results) == 3 {
						add(ret.Results[2])
					}
					return true
				})
			}
		}
	}
	list := make([]string, 0, len(codes))
	for code := range codes {
		list = append(list, code)
	}
	slices.Sort(list)
	return list
}
