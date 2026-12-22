terraform init
terraform fmt
terraform validate
terraform plan

# --- Terraform apply
QA
terraform apply -var-file="environments/prod.tfvars"

terraform destroy

------
Deploy from github to push code