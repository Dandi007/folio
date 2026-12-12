.PHONY: e2e e2e-core e2e-restart e2e-migrate e2e-stdio e2e-postgres e2e-pbt e2e-mutation

e2e:
	@bash e2e/run-e2e.sh all

e2e-core:
	@bash e2e/run-e2e.sh core

e2e-restart:
	@bash e2e/run-e2e.sh restart

e2e-migrate:
	@bash e2e/run-e2e.sh migrate

e2e-stdio:
	@bash e2e/run-e2e.sh stdio

e2e-postgres:
	@bash e2e/run-e2e.sh postgres

e2e-pbt:
	@E2E_ONLY_TESTS="tests/09-stateful-pbt.e2e.ts" bash e2e/run-e2e.sh core

e2e-mutation:
	@bash e2e/run-mutation-check.sh
